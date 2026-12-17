const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestServer } = require('./helpers');

let t, ann, bob, cat, chatId;

before(async () => {
	t = await startTestServer();
	[ann, bob, cat] = [await t.register('Ann'), await t.register('Bob'), await t.register('Cat')];
});
after(() => t.stop());

test('registering twice with the same email is refused; wrong password is refused', async () => {
	const dup = await t.api('POST', '/auth/register', { body: { name: 'Ann', email: 'ann@test.dev', password: 'password123' } });
	assert.equal(dup.status, 409);
	const bad = await t.api('POST', '/auth/login', { body: { email: 'ann@test.dev', password: 'nope-nope-nope' } });
	assert.equal(bad.status, 401);
});

test('routes need a login', async () => {
	assert.equal((await t.api('GET', '/chats')).status, 401);
});

test('opening a chat is idempotent: one chat per pair, whoever opens it', async () => {
	const first = await t.api('POST', '/chats', { token: ann.token, body: { userId: bob.user._id } });
	assert.equal(first.status, 201);
	chatId = first.body.chat._id;
	const again = await t.api('POST', '/chats', { token: bob.token, body: { userId: ann.user._id } });
	assert.equal(again.status, 200);
	assert.equal(again.body.chat._id, chatId);
	assert.equal((await t.api('POST', '/chats', { token: ann.token, body: { userId: ann.user._id } })).status, 400);
});

test('a text message reaches the receiver live, with sent -> delivered -> read ticks for the sender', async () => {
	const [a, b] = [await t.socketFor(ann.token), await t.socketFor(bob.token)];
	const id = '65f000000000000000000001';

	const received = t.waitFor(b, 'newMessageReceived');
	const sent = t.waitFor(a, 'messageSent');
	a.emit('newMessage', { chatId, message: '  hello Bob  ', _id: id });
	const [got, echoed] = await Promise.all([received, sent]);
	assert.equal(got._id, id);
	assert.equal(got.content, 'hello Bob');
	assert.equal(got.sender, ann.user._id);
	assert.equal(echoed._id, id);

	const delivered = t.waitFor(a, 'messages_status');
	b.emit('message_delivered', { chatId, messageIds: [id] });
	assert.deepEqual(await delivered, { chatId, messageIds: [id], status: 'delivered' });

	const read = t.waitFor(a, 'messages_status');
	b.emit('messages_read', { chatId, messageIds: [id] });
	assert.equal((await read).status, 'read');

	// status never goes backwards
	b.emit('message_delivered', { chatId, messageIds: [id] });
	await new Promise((r) => setTimeout(r, 150));
	const { body } = await t.api('GET', `/messages/${chatId}`, { token: ann.token });
	assert.equal(body.messages[0].status, 'read');
});

test('sending the same message id twice stores it once', async () => {
	const a = await t.socketFor(ann.token);
	const id = '65f000000000000000000002';
	const ack1 = await new Promise((r) => a.emit('newMessage', { chatId, message: 'twice', _id: id }, r));
	const ack2 = await new Promise((r) => a.emit('newMessage', { chatId, message: 'twice', _id: id }, r));
	assert.equal(ack1.ok && ack2.ok, true);
	const { body } = await t.api('GET', `/messages/${chatId}`, { token: ann.token });
	assert.equal(body.messages.filter((m) => m._id === id).length, 1);
});

test('empty, over-long and outsider messages are refused', async () => {
	const c = await t.socketFor(cat.token);
	const empty = await new Promise((r) => c.emit('newMessage', { chatId, message: '   ' }, r));
	assert.equal(empty.ok, false);
	const outsider = await new Promise((r) => c.emit('newMessage', { chatId, message: 'let me in' }, r));
	assert.equal(outsider.ok, false);
	const long = await new Promise((r) => c.emit('newMessage', { chatId, message: 'x'.repeat(4001) }, r));
	assert.equal(long.ok, false);
});

test('an outsider cannot read a chat or its messages', async () => {
	assert.equal((await t.api('GET', `/chats/${chatId}`, { token: cat.token })).status, 404);
	assert.equal((await t.api('GET', `/messages/${chatId}`, { token: cat.token })).status, 404);
	assert.equal((await t.api('PUT', `/messages/read/${chatId}`, { token: cat.token })).status, 404);
});

test('chat list shows the last message and the unread count; marking read clears it', async () => {
	let list = (await t.api('GET', '/chats', { token: bob.token })).body.chats;
	assert.equal(list.length, 1);
	assert.equal(list[0].partner._id, ann.user._id);
	assert.equal(list[0].lastMessage.content, 'twice');
	assert.equal(list[0].unreadCount, 1); // "twice" arrived; "hello Bob" was read
	await t.api('PUT', `/messages/read/${chatId}`, { token: bob.token });
	list = (await t.api('GET', '/chats', { token: bob.token })).body.chats;
	assert.equal(list[0].unreadCount, 0);
});

test('messages come in pages, oldest first, with a "before" cursor', async () => {
	const a = await t.socketFor(ann.token);
	for (let i = 1; i <= 5; i++) await new Promise((r) => a.emit('newMessage', { chatId, message: `m${i}` }, r));
	const page1 = (await t.api('GET', `/messages/${chatId}?limit=3`, { token: ann.token })).body;
	assert.deepEqual(page1.messages.map((m) => m.content), ['m3', 'm4', 'm5']);
	assert.equal(page1.hasMore, true);
	const page2 = (await t.api('GET', `/messages/${chatId}?limit=3&before=${page1.messages[0]._id}`, { token: ann.token })).body;
	assert.deepEqual(page2.messages.map((m) => m.content), ['twice', 'm1', 'm2']);
});

test('typing is passed to the other person only', async () => {
	const [a, b] = [await t.socketFor(ann.token), await t.socketFor(bob.token)];
	const typing = t.waitFor(b, 'typing');
	a.emit('typing', { chatId });
	assert.deepEqual(await typing, { chatId, senderId: ann.user._id });
});

test('attachments: upload, share, and refuse a file a browser could run', async () => {
	const b = await t.socketFor(bob.token);
	const form = new FormData();
	form.append('chatId', chatId);
	form.append('files', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt');
	const received = t.waitFor(b, 'newMessageReceived');
	const res = await fetch(`${t.url}/api/messages/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${ann.token}` }, body: form });
	assert.equal(res.status, 201);
	const msg = await received;
	assert.equal(msg.attachments[0].name, 'notes.txt');
	assert.equal(msg.attachments[0].kind, 'file');
	assert.equal((await fetch(`${t.url}${msg.attachments[0].url}`)).status, 200);

	const evil = new FormData();
	evil.append('chatId', chatId);
	evil.append('files', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'x.html');
	const bad = await fetch(`${t.url}/api/messages/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${ann.token}` }, body: evil });
	assert.equal(bad.status, 400);
});

test('a socket without a valid token is refused', async () => {
	await assert.rejects(t.socketFor('not-a-token'));
});

test('reactions: add, change, remove live for both users and persist across reload', async () => {
	const [a, b] = [await t.socketFor(ann.token), await t.socketFor(bob.token)];
	const msgId = '65f000000000000000000099';
	const sentAck = await new Promise((r) => a.emit('newMessage', { chatId, message: 'react to me', _id: msgId }, r));
	assert.equal(sentAck.ok, true);

	// 1. Ann adds 👍 -> both receive messageReactionUpdated
	const bobSawAdd = t.waitFor(b, 'messageReactionUpdated');
	const annAck1 = await new Promise((r) => a.emit('reactToMessage', { chatId, messageId: msgId, emoji: '👍' }, r));
	assert.equal(annAck1.ok, true);
	assert.deepEqual(annAck1.reactions, [{ user: ann.user._id, emoji: '👍' }]);
	assert.deepEqual(await bobSawAdd, { chatId, messageId: msgId, reactions: [{ user: ann.user._id, emoji: '👍' }] });

	// 2. Ann changes to ❤️ -> still one reaction for Ann
	const bobSawChange = t.waitFor(b, 'messageReactionUpdated');
	const annAck2 = await new Promise((r) => a.emit('reactToMessage', { chatId, messageId: msgId, emoji: '❤️' }, r));
	assert.equal(annAck2.ok, true);
	assert.deepEqual(annAck2.reactions, [{ user: ann.user._id, emoji: '❤️' }]);
	assert.deepEqual((await bobSawChange).reactions, [{ user: ann.user._id, emoji: '❤️' }]);

	// 3. Bob also reacts with ❤️ -> both reactions stored
	const annSawBob = t.waitFor(a, 'messageReactionUpdated');
	const bobAck = await new Promise((r) => b.emit('reactToMessage', { chatId, messageId: msgId, emoji: '❤️' }, r));
	assert.equal(bobAck.ok, true);
	assert.equal(bobAck.reactions.length, 2);
	assert.equal((await annSawBob).reactions.length, 2);

	// 4. Reload (GET /messages/:chatId) returns persisted reactions
	const { body } = await t.api('GET', `/messages/${chatId}`, { token: bob.token });
	const found = body.messages.find((m) => m._id === msgId);
	assert.equal(found.reactions.length, 2);

	// 5. Ann toggles ❤️ off -> only Bob's ❤️ remains
	const annAck3 = await new Promise((r) => a.emit('reactToMessage', { chatId, messageId: msgId, emoji: '❤️' }, r));
	assert.equal(annAck3.ok, true);
	assert.deepEqual(annAck3.reactions, [{ user: bob.user._id, emoji: '❤️' }]);

	// 6. Bob clears via REST -> Ann receives live update and reactions are empty
	const annSawClear = t.waitFor(a, 'messageReactionUpdated');
	const restClear = await t.api('PUT', `/messages/${chatId}/${msgId}/reactions`, { token: bob.token, body: { emoji: null } });
	assert.equal(restClear.status, 200);
	assert.deepEqual(restClear.body.reactions, []);
	assert.deepEqual((await annSawClear).reactions, []);
});

test('reactions: outsider, wrong chat, and invalid emojis are rejected', async () => {
	const [a, c] = [await t.socketFor(ann.token), await t.socketFor(cat.token)];
	const msgId = '65f000000000000000000099';

	const outsiderSock = await new Promise((r) => c.emit('reactToMessage', { chatId, messageId: msgId, emoji: '👍' }, r));
	assert.equal(outsiderSock.ok, false);

	const outsiderRest = await t.api('PUT', `/messages/${chatId}/${msgId}/reactions`, { token: cat.token, body: { emoji: '👍' } });
	assert.equal(outsiderRest.status, 404);

	const badEmojiSock = await new Promise((r) => a.emit('reactToMessage', { chatId, messageId: msgId, emoji: '<script>' }, r));
	assert.equal(badEmojiSock.ok, false);

	const badEmojiRest = await t.api('PUT', `/messages/${chatId}/${msgId}/reactions`, { token: ann.token, body: { emoji: 'not-an-emoji' } });
	assert.equal(badEmojiRest.status, 400);

	// Message from another chat cannot be reacted to under this chatId
	const acChat = (await t.api('POST', '/chats', { token: ann.token, body: { userId: cat.user._id } })).body.chat._id;
	const crossChat = await t.api('PUT', `/messages/${acChat}/${msgId}/reactions`, { token: ann.token, body: { emoji: '👍' } });
	assert.equal(crossChat.status, 404);
});

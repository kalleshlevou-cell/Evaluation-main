import { AxiosError, AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import type { ChatSummary, Message, MessageReaction, MessageStatus, User } from '~/types';

const DB_KEY = 'vedaz-chat-local-db-v1';
const CHANNEL_NAME = 'vedaz-chat-local-bus-v1';
const STATUS_RANK: Record<string, number> = { failed: 0, sending: 1, sent: 2, delivered: 3, read: 4 };
const EMOJI_RE = /\p{Extended_Pictographic}/u;

interface StoredUser extends User {
	password: string;
}

interface StoredChat {
	_id: string;
	participants: [string, string];
	lastActivityAt: string;
	createdAt: string;
}

interface LocalDb {
	users: StoredUser[];
	chats: StoredChat[];
	messages: Message[];
}

type BusMessage = {
	targetUserId?: string;
	event: string;
	payload: unknown;
};

const makeHexId = () => {
	const ts = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
	const rand = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
	return ts + rand;
};

const seedDb = (): LocalDb => {
	const now = Date.now();
	const min = 60_000;
	const asha: StoredUser = { _id: '65f100000000000000000001', name: 'Asha Rao', email: 'asha@example.com', password: 'password123', about: 'Available' };
	const ben: StoredUser = { _id: '65f100000000000000000002', name: 'Ben Carter', email: 'ben@example.com', password: 'password123', about: 'Available' };
	const chitra: StoredUser = { _id: '65f100000000000000000003', name: 'Chitra Nair', email: 'chitra@example.com', password: 'password123', about: 'Available' };
	const dev: StoredUser = { _id: '65f100000000000000000004', name: 'Dev Patel', email: 'dev@example.com', password: 'password123', about: 'Available' };

	const chatAB = '65f200000000000000000001';
	const chatAC = '65f200000000000000000002';

	const messages: Message[] = [
		{ _id: '65f300000000000000000001', chat: chatAB, sender: asha._id, content: 'Hey Ben! Are we still on for tomorrow?', reactions: [], status: 'read', createdAt: new Date(now - 5 * min).toISOString() },
		{ _id: '65f300000000000000000002', chat: chatAB, sender: ben._id, content: 'Yes! 10 am works for me.', reactions: [], status: 'read', createdAt: new Date(now - 4 * min).toISOString() },
		{ _id: '65f300000000000000000003', chat: chatAB, sender: asha._id, content: 'Great, see the plan here: https://example.com/plan', reactions: [], status: 'read', createdAt: new Date(now - 3 * min).toISOString() },
		{ _id: '65f300000000000000000004', chat: chatAB, sender: ben._id, content: 'Perfect, thanks 🙌', reactions: [{ user: asha._id, emoji: '👍' }], status: 'delivered', createdAt: new Date(now - 2 * min).toISOString() },
		{ _id: '65f300000000000000000005', chat: chatAC, sender: chitra._id, content: 'Did you get my notes?', reactions: [], status: 'sent', createdAt: new Date(now - 2 * min).toISOString() },
		{ _id: '65f300000000000000000006', chat: chatAC, sender: chitra._id, content: 'Let me know when you have a minute.', reactions: [], status: 'sent', createdAt: new Date(now - 1 * min).toISOString() },
	];

	return {
		users: [asha, ben, chitra, dev],
		chats: [
			{ _id: chatAB, participants: [asha._id, ben._id], lastActivityAt: new Date(now - 2 * min).toISOString(), createdAt: new Date(now - 6 * min).toISOString() },
			{ _id: chatAC, participants: [asha._id, chitra._id], lastActivityAt: new Date(now - 1 * min).toISOString(), createdAt: new Date(now - 6 * min).toISOString() },
		],
		messages,
	};
};

const readDb = (): LocalDb => {
	try {
		const raw = localStorage.getItem(DB_KEY);
		if (raw) return JSON.parse(raw) as LocalDb;
	} catch {
		/* fall back to fresh seed */
	}
	const seeded = seedDb();
	localStorage.setItem(DB_KEY, JSON.stringify(seeded));
	return seeded;
};

const writeDb = (db: LocalDb) => {
	localStorage.setItem(DB_KEY, JSON.stringify(db));
};

const publicUser = ({ password: _p, ...u }: StoredUser): User => u;
const tokenToUserId = (token?: string | null) => (token?.startsWith('local:') ? token.slice(6) : null);
const makeToken = (userId: string) => `local:${userId}`;

const busListeners = new Set<(msg: BusMessage) => void>();
const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;
if (bc) {
	bc.onmessage = (e) => {
		const msg = e.data as BusMessage;
		busListeners.forEach((fn) => fn(msg));
	};
}

const dispatchBus = (targetUserId: string, event: string, payload: unknown) => {
	const msg: BusMessage = { targetUserId, event, payload };
	busListeners.forEach((fn) => fn(msg));
	bc?.postMessage(msg);
};

const otherOf = (chat: StoredChat, me: string) => chat.participants.find((p) => p !== me) || '';

const toChatSummary = (db: LocalDb, chat: StoredChat, me: string): ChatSummary => {
	const partnerId = otherOf(chat, me);
	const partner = db.users.find((u) => u._id === partnerId);
	const chatMsgs = db.messages.filter((m) => m.chat === chat._id).sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
	const last = chatMsgs[chatMsgs.length - 1];
	const unreadCount = chatMsgs.filter((m) => m.sender !== me && m.status !== 'read').length;

	return {
		_id: chat._id,
		partner: partner ? { ...publicUser(partner), online: true } : null,
		lastActivityAt: chat.lastActivityAt,
		lastMessage: last
			? {
					_id: last._id,
					content: last.content,
					hasAttachments: !!last.attachments?.length,
					senderId: last.sender,
					status: last.status,
					createdAt: last.createdAt,
				}
			: null,
		unreadCount,
	};
};

const fileToDataUrl = (file: Blob): Promise<string> =>
	new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(new Error('Could not read file'));
		reader.readAsDataURL(file);
	});

const kindFromMime = (mime = ''): 'image' | 'video' | 'audio' | 'file' => {
	if (mime.startsWith('image/')) return 'image';
	if (mime.startsWith('video/')) return 'video';
	if (mime.startsWith('audio/')) return 'audio';
	return 'file';
};

const buildError = (config: InternalAxiosRequestConfig, status: number, message: string) =>
	new AxiosError(message, String(status), config, null, {
		data: { success: false, message },
		status,
		statusText: message,
		headers: new AxiosHeaders(),
		config,
	});

const buildOk = (config: InternalAxiosRequestConfig, data: unknown, status = 200): AxiosResponse => ({
	data,
	status,
	statusText: 'OK',
	headers: new AxiosHeaders(),
	config,
});

const parseBody = (data: unknown): Record<string, unknown> => {
	if (!data) return {};
	if (typeof data === 'string') {
		try {
			return JSON.parse(data) as Record<string, unknown>;
		} catch {
			return {};
		}
	}
	return data as Record<string, unknown>;
};

export const localAxiosAdapter = async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
	const method = (config.method || 'get').toUpperCase();
	const rawUrl = (config.url || '').split('?')[0];
	const path = rawUrl.replace(/^\/api/, '');
	const authHeader = String(config.headers?.Authorization || config.headers?.authorization || '');
	const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
	const meId = tokenToUserId(bearer);
	const db = readDb();

	const requireUser = () => {
		const user = meId ? db.users.find((u) => u._id === meId) : undefined;
		if (!user) throw buildError(config, 401, 'Unauthorized');
		return user;
	};

	if (method === 'POST' && path === '/auth/register') {
		const body = parseBody(config.data);
		const name = String(body.name || '').trim();
		const email = String(body.email || '').trim().toLowerCase();
		const password = String(body.password || '');
		if (!name || !email || password.length < 8) {
			throw buildError(config, 400, 'Name, valid email, and password (min 8 chars) are required');
		}
		if (db.users.some((u) => u.email?.toLowerCase() === email)) {
			throw buildError(config, 409, 'An account with this email already exists');
		}
		const created: StoredUser = { _id: makeHexId(), name, email, password, about: 'Available' };
		db.users.push(created);
		writeDb(db);
		return buildOk(config, { success: true, token: makeToken(created._id), user: publicUser(created) }, 201);
	}

	if (method === 'POST' && path === '/auth/login') {
		const body = parseBody(config.data);
		const email = String(body.email || '').trim().toLowerCase();
		const password = String(body.password || '');
		const user = db.users.find((u) => u.email?.toLowerCase() === email && u.password === password);
		if (!user) throw buildError(config, 401, 'Invalid email or password');
		return buildOk(config, { success: true, token: makeToken(user._id), user: publicUser(user) });
	}

	if (method === 'GET' && path === '/auth/me') {
		const me = requireUser();
		return buildOk(config, { success: true, user: publicUser(me) });
	}

	if (method === 'GET' && path === '/users') {
		const me = requireUser();
		const q = String((config.params as Record<string, unknown> | undefined)?.search || '').trim().toLowerCase();
		const users = db.users
			.filter((u) => u._id !== me._id && (!q || u.name.toLowerCase().includes(q) || u.email?.toLowerCase() === q))
			.map(publicUser);
		return buildOk(config, { success: true, users });
	}

	if (method === 'GET' && path === '/chats') {
		const me = requireUser();
		const chats = db.chats
			.filter((c) => c.participants.includes(me._id))
			.sort((a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime())
			.map((c) => toChatSummary(db, c, me._id));
		return buildOk(config, { success: true, chats });
	}

	if (method === 'POST' && path === '/chats') {
		const me = requireUser();
		const body = parseBody(config.data);
		const targetId = String(body.userId || '');
		if (!targetId || targetId === me._id) throw buildError(config, 400, "You can't chat with yourself");
		if (!db.users.some((u) => u._id === targetId)) throw buildError(config, 404, 'User not found');

		let chat = db.chats.find((c) => c.participants.includes(me._id) && c.participants.includes(targetId));
		let status = 200;
		if (!chat) {
			const nowIso = new Date().toISOString();
			chat = { _id: makeHexId(), participants: [me._id, targetId], lastActivityAt: nowIso, createdAt: nowIso };
			db.chats.push(chat);
			writeDb(db);
			status = 201;
		}
		return buildOk(config, { success: true, chat: toChatSummary(db, chat, me._id) }, status);
	}

	const getChatMatch = path.match(/^\/chats\/([^/]+)$/);
	if (method === 'GET' && getChatMatch) {
		const me = requireUser();
		const chat = db.chats.find((c) => c._id === getChatMatch[1] && c.participants.includes(me._id));
		if (!chat) throw buildError(config, 404, 'Chat not found');
		return buildOk(config, { success: true, chat: toChatSummary(db, chat, me._id) });
	}

	if (method === 'POST' && path === '/messages/attachments') {
		const me = requireUser();
		const form = config.data as FormData;
		const chatId = String(form.get('chatId') || '');
		const chat = db.chats.find((c) => c._id === chatId && c.participants.includes(me._id));
		if (!chat) throw buildError(config, 404, 'Chat not found');
		const files = form.getAll('files').filter((f): f is File => f instanceof Blob);
		if (!files.length) throw buildError(config, 400, 'Please choose at least one file');

		const attachments = await Promise.all(
			files.map(async (f) => {
				if (f.size > 1_500_000) throw buildError(config, 400, 'Demo browser storage supports files up to 1.5 MB');
				return {
					url: await fileToDataUrl(f),
					name: (f as File).name || 'attachment',
					kind: kindFromMime(f.type),
					mimetype: f.type,
					size: f.size,
				};
			})
		);

		const nowIso = new Date().toISOString();
		const msg: Message = {
			_id: makeHexId(),
			chat: chat._id,
			sender: me._id,
			content: String(form.get('content') || '').trim().slice(0, 4000),
			attachments,
			reactions: [],
			type: 'text',
			status: 'sent',
			createdAt: nowIso,
		};
		db.messages.push(msg);
		chat.lastActivityAt = nowIso;
		writeDb(db);
		dispatchBus(me._id, 'messageSent', msg);
		dispatchBus(otherOf(chat, me._id), 'newMessageReceived', msg);
		return buildOk(config, { success: true, message: msg }, 201);
	}

	const reactMatch = path.match(/^\/messages\/([^/]+)\/([^/]+)\/reactions$/);
	if (method === 'PUT' && reactMatch) {
		const me = requireUser();
		const [, chatId, messageId] = reactMatch;
		const chat = db.chats.find((c) => c._id === chatId && c.participants.includes(me._id));
		if (!chat) throw buildError(config, 404, 'Chat not found');
		const msg = db.messages.find((m) => m._id === messageId && m.chat === chat._id);
		if (!msg) throw buildError(config, 404, 'Message not found');
		const body = parseBody(config.data);
		let reactions: MessageReaction[];
		try {
			reactions = applyReaction(msg, me._id, body.emoji);
		} catch (err) {
			throw buildError(config, 400, err instanceof Error ? err.message : 'Invalid reaction emoji');
		}
		writeDb(db);
		const payload = { chatId: chat._id, messageId: msg._id, reactions };
		dispatchBus(me._id, 'messageReactionUpdated', payload);
		dispatchBus(otherOf(chat, me._id), 'messageReactionUpdated', payload);
		return buildOk(config, { success: true, reactions });
	}

	const readMatch = path.match(/^\/messages\/read\/([^/]+)$/);
	if (method === 'PUT' && readMatch) {
		const me = requireUser();
		const chat = db.chats.find((c) => c._id === readMatch[1] && c.participants.includes(me._id));
		if (!chat) throw buildError(config, 404, 'Chat not found');
		const updatedIds = advanceLocalStatus(db, chat._id, me._id, undefined, 'read');
		writeDb(db);
		return buildOk(config, { success: true, updated: updatedIds.length });
	}

	const listMsgsMatch = path.match(/^\/messages\/([^/]+)$/);
	if (method === 'GET' && listMsgsMatch) {
		const me = requireUser();
		const chat = db.chats.find((c) => c._id === listMsgsMatch[1] && c.participants.includes(me._id));
		if (!chat) throw buildError(config, 404, 'Chat not found');
		const all = db.messages.filter((m) => m.chat === chat._id).sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
		return buildOk(config, { success: true, messages: all, hasMore: false });
	}

	throw buildError(config, 404, `Route not found: ${method} ${path}`);
};

const applyReaction = (msg: Message, userId: string, rawEmoji: unknown): MessageReaction[] => {
	const emoji = rawEmoji === null || rawEmoji === undefined ? null : String(rawEmoji).trim() || null;
	if (emoji && (emoji.length > 16 || /\s/.test(emoji) || !EMOJI_RE.test(emoji))) {
		throw new Error('Invalid reaction emoji');
	}
	const prev = msg.reactions || [];
	const existing = prev.find((r) => r.user === userId);
	const nextEmoji = emoji && existing?.emoji !== emoji ? emoji : null;
	const next = prev.filter((r) => r.user !== userId);
	if (nextEmoji) next.push({ user: userId, emoji: nextEmoji });
	msg.reactions = next;
	return next;
};

const advanceLocalStatus = (db: LocalDb, chatId: string, receiverId: string, messageIds: string[] | undefined, status: MessageStatus) => {
	const targetRank = STATUS_RANK[status] ?? 0;
	const bySender = new Map<string, string[]>();
	for (const m of db.messages) {
		if (m.chat !== chatId || m.sender === receiverId) continue;
		if (messageIds && !messageIds.includes(m._id)) continue;
		if ((STATUS_RANK[m.status] ?? 0) >= targetRank) continue;
		m.status = status;
		bySender.set(m.sender, [...(bySender.get(m.sender) || []), m._id]);
	}
	const changed: string[] = [];
	for (const [senderId, ids] of bySender) {
		changed.push(...ids);
		dispatchBus(senderId, 'messages_status', { chatId, messageIds: ids, status });
	}
	return changed;
};

/** Lightweight Socket.IO-compatible shim backed by localStorage + BroadcastChannel for static demo deployments */
export const createLocalSocket = (token: string) => {
	const me = tokenToUserId(token) || '';
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	const ioListeners = new Map<string, Set<() => void>>();

	const trigger = (event: string, payload?: unknown) => {
		listeners.get(event)?.forEach((fn) => fn(payload));
	};

	const onBus = (msg: BusMessage) => {
		if (msg.targetUserId && msg.targetUserId !== me) return;
		trigger(msg.event, msg.payload);
	};
	busListeners.add(onBus);

	const handleEmit = (event: string, payload: Record<string, unknown> = {}, ack?: (err: Error | null, res?: unknown) => void) => {
		const reply = (res: unknown) => ack?.(null, res);
		const db = readDb();

		if (event === 'newMessage') {
			const content = String(payload.message ?? '').trim();
			const chat = db.chats.find((c) => c._id === payload.chatId && c.participants.includes(me));
			if (!content || !chat) return reply({ ok: false, error: 'Could not send message' });
			const id = String(payload._id || makeHexId());
			let msg = db.messages.find((m) => m._id === id);
			if (!msg) {
				const nowIso = new Date().toISOString();
				msg = { _id: id, chat: chat._id, sender: me, content, reactions: [], type: 'text', status: 'sent', createdAt: nowIso };
				db.messages.push(msg);
				chat.lastActivityAt = nowIso;
				writeDb(db);
			}
			dispatchBus(me, 'messageSent', msg);
			dispatchBus(otherOf(chat, me), 'newMessageReceived', msg);
			return reply({ ok: true });
		}

		if (event === 'reactToMessage') {
			const chat = db.chats.find((c) => c._id === payload.chatId && c.participants.includes(me));
			if (!chat) return reply({ ok: false, error: 'Chat not found' });
			const msg = db.messages.find((m) => m._id === payload.messageId && m.chat === chat._id);
			if (!msg) return reply({ ok: false, error: 'Message not found' });
			try {
				const reactions = applyReaction(msg, me, payload.emoji);
				writeDb(db);
				const out = { chatId: chat._id, messageId: msg._id, reactions };
				dispatchBus(me, 'messageReactionUpdated', out);
				dispatchBus(otherOf(chat, me), 'messageReactionUpdated', out);
				return reply({ ok: true, reactions });
			} catch (err) {
				return reply({ ok: false, error: err instanceof Error ? err.message : 'Invalid reaction' });
			}
		}

		if (event === 'message_delivered' || event === 'messages_read') {
			const status: MessageStatus = event === 'messages_read' ? 'read' : 'delivered';
			const chat = db.chats.find((c) => c._id === payload.chatId && c.participants.includes(me));
			if (chat && Array.isArray(payload.messageIds)) {
				advanceLocalStatus(db, chat._id, me, payload.messageIds.map(String), status);
				writeDb(db);
			}
			return;
		}

		if (event === 'typing' || event === 'stopTyping') {
			const chat = db.chats.find((c) => c._id === payload.chatId && c.participants.includes(me));
			if (chat) dispatchBus(otherOf(chat, me), event, { chatId: chat._id, senderId: me });
		}
	};

	const socketLike = {
		connected: true,
		on: (event: string, fn: (payload: any) => void) => {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)!.add(fn);
			return socketLike;
		},
		off: (event: string, fn: (payload: any) => void) => {
			listeners.get(event)?.delete(fn);
			return socketLike;
		},
		emit: (event: string, payload?: any, ack?: (res: any) => void) => {
			handleEmit(event, payload, ack ? (_err, res) => ack(res) : undefined);
			return socketLike;
		},
		timeout: (_ms: number) => ({
			emit: (event: string, payload: any, ack: (err: Error | null, res?: any) => void) => {
				handleEmit(event, payload, ack);
			},
		}),
		removeAllListeners: () => {
			listeners.clear();
			ioListeners.clear();
		},
		close: () => {
			busListeners.delete(onBus);
			listeners.clear();
			ioListeners.clear();
		},
		io: {
			on: (event: string, fn: () => void) => {
				if (!ioListeners.has(event)) ioListeners.set(event, new Set());
				ioListeners.get(event)!.add(fn);
			},
			off: (event: string, fn: () => void) => {
				ioListeners.get(event)?.delete(fn);
			},
		},
	};

	queueMicrotask(() => {
		const db = readDb();
		const partnerIds = db.chats.filter((c) => c.participants.includes(me)).map((c) => otherOf(c, me));
		trigger('connect');
		trigger('onlineUsers', partnerIds);
	});

	return socketLike;
};

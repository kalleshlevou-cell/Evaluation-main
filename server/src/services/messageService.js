const mongoose = require('mongoose');
const Chat = require('../models/chat.model');
const Message = require('../models/message.model');
const HttpError = require('../utils/httpError');
const { toMessageDto } = require('../utils/messageDto');
const { emitToUser, isOnline } = require('../socket/realtime');
const { isId, otherParticipant } = require('../utils/chatAccess');

const STATUS_RANK = { sent: 0, delivered: 1, read: 2 };
const EMOJI_RE = /\p{Extended_Pictographic}/u;

/**
 * Saves a message and delivers it live.
 *  - `id`: the id the sender's app made up, so the sender, the database and the receiver all use the same one (and a retry
 *    of the same message can't be saved twice)
 *  - the sender's other open apps get `messageSent` (the sending app uses it to show the first tick),
 *    the receiver's apps get `newMessageReceived`
 */
const createMessage = async ({ chat, senderId, id, content = '', attachments = [] }) => {
	const _id = id && mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(id) : new mongoose.Types.ObjectId();

	let message = await Message.findById(_id);
	if (message) {
		// A retry of a message that was already saved: nothing new to store, tell the sender again
		if (String(message.sender) !== String(senderId)) throw new Error('Message id already used');
	} else {
		message = await Message.create({ _id, chat: chat._id, sender: senderId, content, attachments });
		await Chat.updateOne({ _id: chat._id }, { $set: { lastActivityAt: message.createdAt } });
	}

	const dto = toMessageDto(message);
	const receiverId = otherParticipant(chat, senderId);
	emitToUser(senderId, 'messageSent', dto);
	emitToUser(receiverId, 'newMessageReceived', dto);
	return { message, dto };
};

/** Moves messages forward to `status` (never backwards) and tells their senders. Returns the ids that changed. */
const advanceStatus = async ({ chatId, receiverId, messageIds, status }) => {
	const filter = {
		chat: chatId,
		sender: { $ne: receiverId },
		status: { $in: Object.keys(STATUS_RANK).filter((s) => STATUS_RANK[s] < STATUS_RANK[status]) },
	};
	if (messageIds) filter._id = { $in: messageIds.filter((id) => mongoose.isValidObjectId(id)) };

	const rows = await Message.find(filter, { _id: 1, sender: 1 }).lean();
	if (!rows.length) return [];
	await Message.updateMany({ _id: { $in: rows.map((r) => r._id) } }, { $set: { status } });

	const bySender = new Map();
	for (const row of rows) {
		const key = String(row.sender);
		bySender.set(key, [...(bySender.get(key) || []), String(row._id)]);
	}
	for (const [senderId, ids] of bySender) {
		emitToUser(senderId, 'messages_status', { chatId: String(chatId), messageIds: ids, status });
	}
	return rows.map((r) => String(r._id));
};

const validateReactionEmoji = (raw) => {
	if (raw === null || raw === undefined) return null;
	if (typeof raw !== 'string') throw new HttpError(400, 'Invalid reaction emoji');
	const emoji = raw.trim();
	if (!emoji) return null;
	if (emoji.length > 16 || /\s/.test(emoji) || !EMOJI_RE.test(emoji)) {
		throw new HttpError(400, 'Invalid reaction emoji');
	}
	return emoji;
};

/**
 * Sets, changes, or removes a user's reaction on a message (one reaction per person per message; picking the same
 * emoji again removes it) and broadcasts `messageReactionUpdated` to both participants.
 */
const toggleReaction = async ({ chat, messageId, userId, emoji }) => {
	if (!isId(messageId)) throw new HttpError(400, 'Invalid message id');
	const msg = await Message.findOne({ _id: messageId, chat: chat._id }, { _id: 1, reactions: 1 }).lean();
	if (!msg) throw new HttpError(404, 'Message not found');

	const normalized = validateReactionEmoji(emoji);
	const existing = (msg.reactions || []).find((r) => String(r.user) === String(userId));
	const nextEmoji = normalized && existing?.emoji !== normalized ? normalized : null;

	await Message.updateOne({ _id: msg._id }, { $pull: { reactions: { user: userId } } });
	if (nextEmoji) {
		await Message.updateOne(
			{ _id: msg._id, 'reactions.user': { $ne: userId } },
			{ $push: { reactions: { user: userId, emoji: nextEmoji } } }
		);
	}

	const updated = await Message.findById(msg._id, { reactions: 1 }).lean();
	const reactions = (updated?.reactions || []).map((r) => ({ user: String(r.user), emoji: r.emoji }));
	const payload = { chatId: String(chat._id), messageId: String(msg._id), reactions };
	emitToUser(userId, 'messageReactionUpdated', payload);
	emitToUser(otherParticipant(chat, userId), 'messageReactionUpdated', payload);
	return reactions;
};

module.exports = { createMessage, advanceStatus, toggleReaction, isOnline };

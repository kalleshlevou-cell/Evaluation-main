import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import { SERVER_URL, USE_LOCAL_DEMO } from '~/lib/api';
import { createLocalSocket } from '~/lib/localStore';
import { useAuth } from './AuthContext';

interface SocketValue {
	socket: Socket | null;
	connected: boolean;
	/** ids of the people (that you chat with) who have the app open right now */
	onlineUsers: Set<string>;
}

const SocketContext = createContext<SocketValue>({ socket: null, connected: false, onlineUsers: new Set() });

export const SocketProvider = ({ children }: { children: ReactNode }) => {
	const { token, user } = useAuth();
	const [socket, setSocket] = useState<Socket | null>(null);
	const [connected, setConnected] = useState(false);
	const [onlineUsers, setOnlineUsers] = useState<Set<string>>(new Set());

	useEffect(() => {
		if (!token || !user) return;
		const s = USE_LOCAL_DEMO
			? (createLocalSocket(token) as unknown as Socket)
			: io(SERVER_URL || undefined, { auth: { token }, transports: ['websocket', 'polling'] });
		s.on('connect', () => setConnected(true));
		s.on('disconnect', () => setConnected(false));
		s.on('onlineUsers', (ids: string[]) => setOnlineUsers(new Set(ids)));
		s.on('isOnline', ({ userId, online }: { userId: string; online: boolean }) =>
			setOnlineUsers((prev) => {
				const next = new Set(prev);
				if (online) next.add(userId);
				else next.delete(userId);
				return next;
			})
		);
		setSocket(s);
		return () => {
			s.removeAllListeners();
			s.close();
			setSocket(null);
			setConnected(false);
			setOnlineUsers(new Set());
		};
	}, [token, user?._id]); // eslint-disable-line react-hooks/exhaustive-deps

	return <SocketContext.Provider value={{ socket, connected, onlineUsers }}>{children}</SocketContext.Provider>;
};

export const useSocket = () => useContext(SocketContext);

/** Listens to a socket event for as long as the component is mounted. The handler may change on every render. */
export const useSocketEvent = <T,>(event: string, handler: (payload: T) => void) => {
	const { socket } = useSocket();
	const saved = useRef(handler);
	saved.current = handler;
	useEffect(() => {
		if (!socket) return;
		const listener = (payload: T) => saved.current(payload);
		socket.on(event, listener);
		return () => {
			socket.off(event, listener);
		};
	}, [socket, event]);
};

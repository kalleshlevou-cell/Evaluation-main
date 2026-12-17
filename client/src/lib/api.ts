import axios from 'axios';
import { localAxiosAdapter } from './localStore';

// In development the Vite proxy forwards /api, /uploads and /socket.io to the server (same origin).
// For a production build served from another origin, set VITE_API_URL at build time.
// When deployed statically without VITE_API_URL (e.g. Vercel frontend-only demo), fall back to localStorage + BroadcastChannel.
export const SERVER_URL: string = import.meta.env.VITE_API_URL || '';
export const USE_LOCAL_DEMO = !import.meta.env.DEV && !SERVER_URL;

const TOKEN_KEY = 'vedaz-chat-token';
export const getToken = () =>
	USE_LOCAL_DEMO ? sessionStorage.getItem(TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY) : localStorage.getItem(TOKEN_KEY);
export const setToken = (token: string | null) => {
	if (USE_LOCAL_DEMO) {
		if (token) {
			sessionStorage.setItem(TOKEN_KEY, token);
			localStorage.setItem(TOKEN_KEY, token);
		} else {
			sessionStorage.removeItem(TOKEN_KEY);
			localStorage.removeItem(TOKEN_KEY);
		}
		return;
	}
	if (token) localStorage.setItem(TOKEN_KEY, token);
	else localStorage.removeItem(TOKEN_KEY);
};

/** Files are served by the server: turn "/uploads/x.png" into a URL the browser can load */
export const fileUrl = (url: string) =>
	url.startsWith('http') || url.startsWith('blob:') || url.startsWith('data:') ? url : `${SERVER_URL}${url}`;

export const api = axios.create({
	baseURL: `${SERVER_URL}/api`,
	...(USE_LOCAL_DEMO ? { adapter: localAxiosAdapter } : {}),
});

api.interceptors.request.use((config) => {
	const token = getToken();
	if (token) config.headers.Authorization = `Bearer ${token}`;
	return config;
});

export const errorMessage = (err: unknown, fallback = 'Something went wrong') =>
	(axios.isAxiosError(err) && err.response?.data?.message) || (err instanceof Error && err.message) || fallback;

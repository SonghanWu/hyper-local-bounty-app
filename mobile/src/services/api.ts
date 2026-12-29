import axios, { AxiosError } from 'axios';
import * as SecureStore from 'expo-secure-store';
import { AuthResponse, RegisterRequest, LoginRequest, User } from '../types/user.types';
import { API_BASE_URL } from '../../config/api.config';

const API_URL = API_BASE_URL;

const api = axios.create({
  baseURL: API_URL,
  timeout: 15000, // 15 seconds timeout (increased for slower networks)
  headers: {
    'Content-Type': 'application/json',
  },
});

// Add token to requests automatically
api.interceptors.request.use(
  async (config) => {
    const token = await SecureStore.getItemAsync('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    console.log(`[API Request] ${config.method?.toUpperCase()} ${config.url}`);
    return config;
  },
  (error) => {
    console.log('[API Request Error]', error.message);
    return Promise.reject(error);
  }
);

let onSessionExpired: (() => void) | null = null;
let expiredToken: string | null = null;

/** Called once when the server no longer accepts the saved login. */
export function setSessionExpiredHandler(handler: (() => void) | null) {
  onSessionExpired = handler;
}

/** Logins last a week and end early when the password changes on another phone. */
async function dropExpiredSession(error: any) {
  const sent = error.config?.headers?.Authorization;
  if (error.response?.status !== 401 || !sent) return;
  // Not one from before a new login, and only the first of several requests at once
  const token = await SecureStore.getItemAsync('token');
  if (sent !== `Bearer ${token}` || token === expiredToken) return;
  expiredToken = token;
  await SecureStore.deleteItemAsync('token');
  onSessionExpired?.();
}

// Add response interceptor for debugging
api.interceptors.response.use(
  (response) => {
    // A public Wi-Fi's own login page answers instead of our server
    if (typeof response.data === 'string') {
      throw new AxiosError('Not an answer from PinGig', AxiosError.ERR_BAD_RESPONSE, response.config, response.request);
    }
    console.log(`[API Response] ${response.status} ${response.config.url}`);
    return response;
  },
  async (error) => {
    if (error.response) {
      console.log(`[API Error] ${error.response.status} ${error.response.config.url}`);
      console.log('[API Error Data]', JSON.stringify(error.response.data, null, 2));
    } else if (error.request) {
      console.log('[API Network Error] No response received');
      console.log('[API URL]', API_URL);
      console.log('[Error Details]', error.message);
    } else {
      console.log('[API Error]', error.message);
    }
    await dropExpiredSession(error).catch(() => {});
    return Promise.reject(error);
  }
);

/** Asks without the reactions above, when a 401 is an answer and not the end of the login. */
const quietly = axios.create({ baseURL: API_URL, timeout: 15000 });

export const authApi = {
  register: async (data: RegisterRequest): Promise<AuthResponse> => {
    const response = await api.post<AuthResponse>('/auth/register', data);
    // Store token securely
    await SecureStore.setItemAsync('token', response.data.token);
    return response.data;
  },

  login: async (data: LoginRequest): Promise<AuthResponse> => {
    const response = await api.post<AuthResponse>('/auth/login', data);
    // Store token securely
    await SecureStore.setItemAsync('token', response.data.token);
    return response.data;
  },

  getProfile: async (): Promise<User> => {
    const response = await api.get<User>('/auth/me');
    return response.data;
  },

  /** Whether the server has ended the login saved here, e.g. because the account is gone. */
  hasEnded: async (): Promise<boolean> => {
    const token = await SecureStore.getItemAsync('token');
    return quietly
      .get('/users/me', { headers: { Authorization: `Bearer ${token}` } })
      .then(() => false)
      .catch((error) => error.response?.status === 401);
  },

  /** Logs in again if this password is right. */
  accepts: async (data: LoginRequest): Promise<boolean> => {
    try {
      const { data: answer } = await quietly.post<AuthResponse>('/auth/login', data);
      await SecureStore.setItemAsync('token', answer.token);
      return true;
    } catch {
      return false;
    }
  },

  /** A new login for this phone, e.g. after changing the password. */
  saveToken: async (token: string): Promise<void> => {
    await SecureStore.setItemAsync('token', token);
  },

  logout: async (): Promise<void> => {
    await SecureStore.deleteItemAsync('token');
  },

  getToken: async (): Promise<string | null> => {
    return await SecureStore.getItemAsync('token');
  },
};

export default api;

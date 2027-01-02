import axios, { AxiosError, AxiosResponse } from 'axios';
import * as SecureStore from 'expo-secure-store';
import { AuthResponse, RegisterRequest, LoginRequest, User } from '../types/user.types';
import { API_BASE_URL } from '../../config/api.config';
import { heardTime } from '../utils/serverClock';
import { currentLogin, ifStillOn, loginChanged } from './login';

declare module 'axios' {
  export interface AxiosRequestConfig {
    /** Not about anyone in particular, so the answer counts whoever is logged in by then. */
    forAnyone?: boolean;
    /** The login that asked. */
    login?: number;
    /** This request replaces or ends the login itself, see whileLoginChanges(). */
    changesLogin?: boolean;
    /** Asked a second time, with the new login. */
    again?: boolean;
    /** Asked from a sign-in screen, so no saved login goes with it. */
    signedOut?: boolean;
  }
}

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
    config.login = config.forAnyone ? undefined : currentLogin();
    // Not read for those who are signing in: on Android a saved login can be
    // unreadable for good, and only writing a new one over it helps
    const token = config.signedOut ? null : await SecureStore.getItemAsync('token');
    await stillAsked(config);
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

/** Not from the login page of a Wi-Fi, which has a clock of its own. */
const heardFrom = (response?: AxiosResponse) => {
  if (response?.data && typeof response.data === 'object') heardTime(response.headers?.date);
};

// Before anything waits: the later it is read, the more it is off
api.interceptors.response.use(
  (response) => {
    heardFrom(response);
    return response;
  },
  (error) => {
    heardFrom(error?.response);
    return Promise.reject(error);
  },
);

/** Stops here for good if whoever asked has logged out since. */
const stillAsked = (config?: { login?: number }) => ifStillOn(config?.login ?? currentLogin(), undefined);

let loginChange = { login: 0, over: Promise.resolve<unknown>(undefined) };

/**
 * For a new password or deleting the account: the server ends the old login
 * before its answer says so, and what is asked meanwhile must not take that for
 * an expired login. Requests within `work` need `changesLogin`.
 */
export function whileLoginChanges<T>(work: () => Promise<T>): Promise<T> {
  const login = currentLogin();
  const change = work();
  loginChange = { login, over: change.catch(() => undefined) };
  return change;
}

/** Refused with the old login while a new one was on its way: ask again with that. */
async function withNewLogin(error: any) {
  const { config, response } = error;
  const sent = config?.headers?.Authorization;
  if (response?.status !== 401 || !sent || config.changesLogin || config.forAnyone || config.again) return null;
  // A change that was logged out of never ends, and is not the next login's to wait for
  if (loginChange.login === config.login) await loginChange.over;
  await stillAsked(config);
  const token = await SecureStore.getItemAsync('token');
  return token && sent !== `Bearer ${token}` ? api.request({ ...config, again: true }) : null;
}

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
  // An Android phone with no room left can't; the handler tries again
  await SecureStore.deleteItemAsync('token').catch(() => undefined);
  onSessionExpired?.();
}

/** A public Wi-Fi's own login page answers instead of our server. */
function ours(response: AxiosResponse) {
  if (typeof response.data === 'string') {
    throw new AxiosError('Not an answer from PinGig', AxiosError.ERR_BAD_RESPONSE, response.config, response.request);
  }
  return response;
}

// Add response interceptor for debugging
api.interceptors.response.use(
  async (response) => {
    await stillAsked(response.config);
    ours(response);
    console.log(`[API Response] ${response.status} ${response.config.url}`);
    return response;
  },
  async (error) => {
    await stillAsked(error.config);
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
    const answer = await withNewLogin(error);
    if (answer) return answer;
    await dropExpiredSession(error).catch(() => {});
    return Promise.reject(error);
  }
);

/** Asks without the reactions above, when a 401 is an answer and not the end of the login. */
const quietly = axios.create({ baseURL: API_URL, timeout: 15000 });
quietly.interceptors.response.use(ours);

/** The keychain can refuse for a moment. */
async function untilItWorks(change: () => Promise<void>): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      return await change();
    } catch (error) {
      if (tries === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

export const authApi = {
  register: async (data: RegisterRequest): Promise<AuthResponse> => {
    const response = await api.post<AuthResponse>('/auth/register', data, { signedOut: true });
    loginChanged();
    // Store token securely
    await SecureStore.setItemAsync('token', response.data.token);
    return response.data;
  },

  login: async (data: LoginRequest): Promise<AuthResponse> => {
    const response = await api.post<AuthResponse>('/auth/login', data, { signedOut: true });
    loginChanged();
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
    const login = currentLogin();
    const token = await SecureStore.getItemAsync('token');
    const ended = await quietly
      .get('/users/me', { headers: { Authorization: `Bearer ${token}` } })
      .then(() => false)
      .catch((error) => error.response?.status === 401);
    return ifStillOn(login, ended);
  },

  /** Logs in again if this password is right. */
  accepts: async (data: LoginRequest): Promise<boolean> => {
    const login = currentLogin();
    const answer = await quietly.post<AuthResponse>('/auth/login', data).catch(() => null);
    await ifStillOn(login, undefined);
    if (!answer) return false;
    await SecureStore.setItemAsync('token', answer.data.token);
    return true;
  },

  /** A new login for this phone, e.g. after changing the password. */
  /** After a new password the old login is over, so without this one they are logged out. */
  saveToken: (token: string): Promise<void> => untilItWorks(() => SecureStore.setItemAsync('token', token)),

  /** Left behind, it would log them in again when the app is next opened. */
  logout: (): Promise<void> => untilItWorks(() => SecureStore.deleteItemAsync('token')),

  getToken: async (): Promise<string | null> => {
    return await SecureStore.getItemAsync('token');
  },
};

export default api;

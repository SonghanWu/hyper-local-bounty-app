export interface User {
  id: string;
  email?: string;
  phone?: string;
  name: string;
  avatar?: string;
  rating: number;
  emailVerified?: boolean;
  /** A practice account: no money moves */
  demo?: boolean;
}

export interface AuthResponse {
  user: User;
  token: string;
  /** False after a sign-up whose code could not be mailed. */
  codeSent?: boolean;
}

export interface RegisterRequest {
  email?: string;
  phone?: string;
  password: string;
  name: string;
}

export interface LoginRequest {
  identifier: string; // email or phone
  password: string;
}

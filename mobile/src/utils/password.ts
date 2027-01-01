/** What the server asks for besides the length. Ü and Ñ are uppercase letters too. */
export const isMixed = (password: string) =>
  password !== password.toLowerCase() && password !== password.toUpperCase() && /[0-9]/.test(password);

import { JwtService } from '@nestjs/jwt';
import { Socket } from 'socket.io';
import { UsersService } from '../users/users.service';

/**
 * Checks the login a socket connects with and joins it to `room(userId)`, or
 * hangs up. Whatever the client sends meanwhile waits, so a login that has
 * ended can't slip anything in.
 */
export async function admitSocket(
  client: Socket,
  jwtService: JwtService,
  usersService: UsersService,
  room: (userId: string) => string,
): Promise<void> {
  /** False: this login is not valid, or not any more. Null: it can't be looked up now. */
  const check = async (): Promise<boolean | null> => {
    let payload: { sub: string; iat: number };
    try {
      payload = jwtService.verify(client.handshake.auth?.token || client.handshake.headers?.authorization?.split(' ')[1]);
    } catch {
      return false;
    }
    try {
      // The token outlives a deleted account or an old password
      const user = await usersService.findById(payload.sub);
      if (!user?.acceptsTokenFrom(payload.iat)) return false;
      client.data.userId = user.id;
      client.join(room(user.id));
      // Once more: the first answer may be old by now
      return !!(await usersService.findById(user.id))?.acceptsTokenFrom(payload.iat);
    } catch (error) {
      console.error('Socket login failed:', error.message);
      return null;
    }
  };
  const admitted = check();
  client.use(async (_, next) => {
    if (await admitted) next();
  });
  const isIn = await admitted;
  if (isIn === false) client.disconnect();
  // As if the line broke: the phone comes back by itself, each after a pause of its own. Told
  // that the server hung up, all of them would ask about their login, and make things worse
  else if (isIn === null) client.conn.close();
}

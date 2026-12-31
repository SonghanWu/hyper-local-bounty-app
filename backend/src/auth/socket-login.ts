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
  const check = async () => {
    try {
      const token = client.handshake.auth?.token || client.handshake.headers?.authorization?.split(' ')[1];
      if (!token) return false;
      const payload = jwtService.verify(token);
      // The token outlives a deleted account or an old password
      const user = await usersService.findById(payload.sub);
      if (!user?.acceptsTokenFrom(payload.iat)) return false;
      client.data.userId = user.id;
      client.join(room(user.id));
      // Once more: the first answer may be old by now
      return !!(await usersService.findById(user.id))?.acceptsTokenFrom(payload.iat);
    } catch (error) {
      console.error('Socket login failed:', error.message);
      return false;
    }
  };
  const admitted = check();
  client.use(async (_, next) => {
    if (await admitted) next();
  });
  if (!(await admitted)) client.disconnect();
}

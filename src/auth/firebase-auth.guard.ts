// src/auth/firebase-auth.guard.ts
import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { FirebaseService } from './firebase.service';

@Injectable()
export class FirebaseAuthGuard implements CanActivate {
  constructor(private firebaseService: FirebaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const token = request.headers.authorization?.split(' ')[1];

    // console.log('token:', token);

    if (!token) {
      // Throw 401 instead of returning false (NestJS turns false into 403),
      // so clients can distinguish unauthenticated/expired requests from permission denials.
      throw new UnauthorizedException('Authentication token missing');
    }

    try {
      const decodedToken = await this.firebaseService.verifyToken(token);
      // console.log('decodedToken:', decodedToken);
      request.user = decodedToken;
      return true;
    } catch (err) {
      // Explicit 401 triggers token refresh and the session-expired banner on the frontend.
      throw new UnauthorizedException('Invalid or expired authentication token');
    }
  }
}

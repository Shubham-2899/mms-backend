import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { FirebaseAuthGuard } from './firebase-auth.guard';
import { FirebaseService } from './firebase.service';

@Injectable()
export class AdminAuthGuard extends FirebaseAuthGuard implements CanActivate {
  constructor(firebaseService: FirebaseService) {
    super(firebaseService);
  }
  /**
   * Checks if the user has the 'admin' claim.
   * Throws 401 via FirebaseAuthGuard if unauthenticated, or 403 if lacking the 'admin' claim.
   * @param context - ExecutionContext
   * @returns Promise<boolean> - true if the user is authenticated and has the 'admin' claim
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isAuthenticated = await super.canActivate(context);
    if (!isAuthenticated) return false;

    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (user?.admin !== true) {
      // Authenticated but unauthorized — return 403 so clients do not treat this as token expiry.
      throw new ForbiddenException('Admin access required');
    }

    return true;
  }
}

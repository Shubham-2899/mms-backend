jest.mock('./bounce-poller.service', () => ({
  BouncePollerService: class BouncePollerService {},
}));
jest.mock('../servers-domains/schemas/server-domain.schema', () => ({
  ServerDomain: class ServerDomain {},
  ServerDomainSchema: {},
}));

import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { AdminAuthGuard } from '../auth/admin-auth.guard';
import { AuthModule } from '../auth/auth.module';
import { FirebaseService } from '../auth/firebase.service';
import { BouncePollerService } from './bounce-poller.service';
import { BounceController } from './bounce.controller';
import { BounceModule } from './bounce.module';
import { BouncedEmail } from './schemas/bounced-email.schema';

describe('BounceController', () => {
  let controller: BounceController;
  let guard: AdminAuthGuard;
  let pollerService: { pollDomain: jest.Mock };
  let firebaseService: { verifyToken: jest.Mock };

  beforeEach(async () => {
    pollerService = {
      pollDomain: jest.fn(),
    };
    firebaseService = {
      verifyToken: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [BounceController],
      providers: [
        { provide: BouncePollerService, useValue: pollerService },
        { provide: getModelToken(BouncedEmail.name), useValue: {} },
        { provide: FirebaseService, useValue: firebaseService },
        AdminAuthGuard,
      ],
    }).compile();

    controller = module.get<BounceController>(BounceController);
    guard = module.get<AdminAuthGuard>(AdminAuthGuard);
  });

  it('requires AdminAuthGuard on BounceController and imports AuthModule in BounceModule', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, BounceController);
    const imports = Reflect.getMetadata(MODULE_METADATA.IMPORTS, BounceModule);

    expect(guards).toEqual([AdminAuthGuard]);
    expect(imports).toContain(AuthModule);
  });

  it('rejects unauthenticated and non-admin requests via AdminAuthGuard', async () => {
    const makeCtx = (authHeader?: string) => {
      const req: Record<string, any> = {
        headers: authHeader ? { authorization: authHeader } : {},
      };
      return {
        switchToHttp: () => ({
          getRequest: () => req,
        }),
      } as any;
    };

    await expect(guard.canActivate(makeCtx())).rejects.toThrow(UnauthorizedException);

    firebaseService.verifyToken.mockResolvedValue({ uid: 'u1', admin: false });
    await expect(guard.canActivate(makeCtx('Bearer valid-user-token'))).rejects.toThrow(
      ForbiddenException,
    );

    firebaseService.verifyToken.mockResolvedValue({ uid: 'a1', admin: true });
    await expect(guard.canActivate(makeCtx('Bearer valid-admin-token'))).resolves.toBe(true);
  });

  it('omits stack trace and handles non-Error rejections when pollDomain fails', async () => {
    pollerService.pollDomain.mockRejectedValueOnce(new Error('IMAP timeout'));

    const res = await controller.pollDomain('example.com');

    expect(res).toEqual({
      success: false,
      message: 'IMAP timeout',
      hint: 'Check that the bounces@<domain> mailbox exists and BOUNCE_IMAP_PORT/BOUNCE_IMAP_SECURE env vars are correct',
    });
    expect(res).not.toHaveProperty('stack');

    pollerService.pollDomain.mockRejectedValueOnce('socket closed');
    const nonErrorRes = await controller.pollDomain('example.com');
    expect(nonErrorRes.message).toBe('socket closed');
    expect(nonErrorRes).not.toHaveProperty('stack');
  });
});

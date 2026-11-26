import { DynamicModule, Module } from '@nestjs/common';
import { AdminFilesService } from './admin/admin-files.service';
import { AdminUsersService } from './admin/admin-users.service';
import { AdminController } from './admin/admin.controller';
import { AuditService } from './audit/audit.service';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { BootstrapAdminService } from './auth/bootstrap-admin.service';
import { AdminGuard, AuthGuard } from './auth/guards';
import { SessionMiddleware } from './auth/session.middleware';
import { SessionService } from './auth/session.service';
import { AppConfig } from './config/app-config';
import { KeyringService } from './crypto/keyring.service';
import { PasswordHasher } from './crypto/password-hasher.service';
import { DownloadService } from './files/download.service';
import { FileAccessService } from './files/file-access.service';
import { FileLifecycleService } from './files/file-lifecycle.service';
import { FilesController } from './files/files.controller';
import { FilesService } from './files/files.service';
import { HealthController } from './health/health.controller';
import { PrismaService } from './prisma/prisma.service';
import { ScannerService } from './scanning/scanner.service';
import { CsrfMiddleware } from './security/csrf.middleware';
import { RateLimitService } from './security/rate-limit.service';
import { RequestThrottleMiddleware } from './security/request-throttle.middleware';
import { SecurityEventsService } from './security/security-events.service';
import { SettingsService } from './settings/settings.service';
import { GuestAccessService } from './shares/guest-access.service';
import { SharesService } from './shares/shares.service';
import { BlobReaderService } from './storage/blob-reader.service';
import { BlobStorageService } from './storage/blob-storage.service';
import { QuotaService } from './storage/quota.service';
import { ReconciliationService } from './storage/reconciliation.service';
import { UploadCleanupService } from './uploads/upload-cleanup.service';
import { UploadFinalizerService } from './uploads/upload-finalizer.service';
import { UploadsController } from './uploads/uploads.controller';
import { UploadsService } from './uploads/uploads.service';
import { MaintenanceService } from './worker/maintenance.service';

/**
 * Single application module. Code is organised by domain folders
 * (auth, uploads, files, shares, admin, storage, security, worker); one Nest
 * module keeps dependency wiring explicit and free of import cycles.
 */
@Module({})
export class AppModule {
  static register(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      controllers: [AuthController, UploadsController, FilesController, AdminController, HealthController],
      providers: [
        { provide: AppConfig, useValue: config },
        // infrastructure
        PrismaService,
        KeyringService,
        PasswordHasher,
        BlobStorageService,
        BlobReaderService,
        // security
        RateLimitService,
        SecurityEventsService,
        AuditService,
        RequestThrottleMiddleware,
        SessionMiddleware,
        CsrfMiddleware,
        AuthGuard,
        AdminGuard,
        // domain
        SettingsService,
        SessionService,
        AuthService,
        BootstrapAdminService,
        QuotaService,
        UploadCleanupService,
        UploadFinalizerService,
        UploadsService,
        ScannerService,
        FileAccessService,
        FileLifecycleService,
        FilesService,
        DownloadService,
        SharesService,
        GuestAccessService,
        AdminUsersService,
        AdminFilesService,
        ReconciliationService,
        MaintenanceService,
      ],
    };
  }
}

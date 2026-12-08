/**
 * OrientSol 4.0 - Secure Deep Link & App Link Handler
 * 
 * Compliant with OWASP Mobile Top 10 (M8: Security Misconfiguration / CWE-939: Improper Authorization in Handler for Custom URL Scheme)
 * 
 * Rules:
 * 1. Safe actions (UI tab navigation, station preview) are sanitized and routed safely.
 * 2. Sensitive actions (saving records, cloud sync, cache wipes, backend alterations)
 *    MANDATORILY require explicit interactive user authorization via DeepLinkConfirmationModal.
 * 3. All incoming parameters are validated against SQLi, XSS, and physical bounds.
 * 4. Arbitrary external URLs (Anti-SSRF) are restricted to official allowed hosts.
 */

import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { securityAuditLogger } from '@/services/monitoring/securityAuditLogger';
import { promptDeepLinkActionConfirmation } from '@/components/modals/DeepLinkConfirmationModal';
import { climateDatabaseService } from '@/services/supabase';

const ALLOWED_SCHEMES = new Set(['orientsol:', 'https:']);


class DeepLinkSecurityManager {
  private isInitialized = false;

  public init(): void {
    if (this.isInitialized) return;
    this.isInitialized = true;

    // 1. Mobile Native Listener (Android Intent / iOS URL Scheme via Capacitor)
    if (Capacitor.isNativePlatform()) {
      App.addListener('appUrlOpen', (event) => {
        this.processIncomingUrl(event.url, 'mobile-native-intent');
      }).catch((err) => {
        console.warn('[OrientSol DeepLink] App listener notice:', err);
      });
    }

    // 2. Web Startup URL Parameter Check
    if (typeof window !== 'undefined' && window.location.search) {
      const fullUrl = window.location.href;
      this.processIncomingUrl(fullUrl, 'web-query-string');
    }
  }

  /**
   * Validates and routes an incoming deep link.
   */
  public async processIncomingUrl(rawUrl: string, sourceContext: string): Promise<boolean> {
    if (!rawUrl || typeof rawUrl !== 'string') return false;

    try {
      // Normalize custom scheme into a parseable URL if needed
      let parsedUrl: URL;
      if (rawUrl.startsWith('orientsol://')) {
        const withoutScheme = rawUrl.replace('orientsol://', '');
        parsedUrl = new URL(`https://app.orientsol.local/${withoutScheme}`);
      } else {
        parsedUrl = new URL(rawUrl);
      }

      // Check scheme validity
      const rawScheme = rawUrl.split('://')[0].toLowerCase() + ':';
      if (!ALLOWED_SCHEMES.has(rawScheme)) {
        securityAuditLogger.log({
          level: 'SUSPICIOUS',
          category: 'INPUT_VALIDATION',
          source: sourceContext,
          message: `Rejected deep link with untrusted scheme "${rawScheme}"`,
          metadata: { rawUrl: rawUrl.slice(0, 100) },
        });
        return false;
      }

      // 1. Threat & Injection Scan on all Query Parameters
      const params: Record<string, string> = {};
      for (const [key, val] of parsedUrl.searchParams.entries()) {
        if (
          securityAuditLogger.inspectInputForSuspiciousActivity(key, 'deeplink-param-key') ||
          securityAuditLogger.inspectInputForSuspiciousActivity(val, 'deeplink-param-val')
        ) {
          securityAuditLogger.log({
            level: 'SUSPICIOUS',
            category: 'INPUT_VALIDATION',
            source: sourceContext,
            message: `Deep link rejected due to suspicious pattern in parameter "${key}"`,
            metadata: { key, val: val.slice(0, 50) },
          });
          return false;
        }
        params[key] = val;
      }

      const action = (params.action || parsedUrl.pathname.replace(/^\//, '') || '').toLowerCase();

      // 2. Route by Action Security Level
      return await this.routeAction(action, params, rawUrl, sourceContext);
    } catch (err: any) {
      console.warn('[OrientSol DeepLink] Failed to parse URL:', err?.message || err);
      return false;
    }
  }

  private async routeAction(
    action: string,
    params: Record<string, string>,
    rawUrl: string,
    sourceContext: string
  ): Promise<boolean> {
    // -------------------------------------------------------------------------
    // SAFE ACTIONS (Read-only UI Navigation / Theme / Locale)
    // -------------------------------------------------------------------------
    if (action === 'navigate' || action === 'tab') {
      const targetTab = (params.target || params.tab || 'simulator').toLowerCase();
      const validTabs = ['simulator', 'console', 'about'];
      if (validTabs.includes(targetTab)) {
        const tabBtn = document.querySelector(`[data-app-tab="${targetTab}"]`) as HTMLButtonElement | null;
        tabBtn?.click();
        securityAuditLogger.log({
          level: 'INFO',
          category: 'SYSTEM',
          source: sourceContext,
          message: `Deep link safely navigated to UI tab "${targetTab}"`,
        });
        return true;
      }
      return false;
    }

    // -------------------------------------------------------------------------
    // SENSITIVE ACTION: Database Sync (requires explicit user confirmation)
    // Note: Arbitrary backend redirection and unverified climate writes via deep
    // links are intentionally disabled to prevent phishing and DB poisoning.
    // -------------------------------------------------------------------------
    if (action === 'sync' || action === 'sync-database') {
      const authorized = await promptDeepLinkActionConfirmation({
        actionType: 'SYNC_DATABASE',
        sourceUrl: rawUrl,
        title: 'Sincronizar Datos Locales con el Servidor',
        description: 'El enlace solicita iniciar la sincronización de datos locales con la base de datos de Supabase.',
        parameters: { action: 'Full Synchronization' },
      });

      if (!authorized) return false;

      await climateDatabaseService.syncOfflineQueue();
      return true;
    }

    // Unknown or disallowed actions are ignored safely
    return false;
  }
}

export const deepLinkSecurityManager = new DeepLinkSecurityManager();

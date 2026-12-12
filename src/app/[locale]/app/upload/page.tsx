'use client';

import { useTranslations } from 'next-intl';
import { brandName } from '@/lib/brand';
import { useUpload } from '@/hooks/useUpload';
import { useLeaveGuard } from '@/hooks/useLeaveGuard';
import { DropZone } from '@/components/upload/DropZone';
import { UploadProgress } from '@/components/upload/UploadProgress';
import { useWakeLock } from '@/hooks/useWakeLock';
import { isMobileDevice } from '@/utils/device';
import { PhotoGrid } from '@/components/upload/PhotoGrid';
import { DropboxImport } from '@/components/upload/DropboxImport';
import { CloudIntentPlaceholder } from '@/components/upload/CloudIntentPlaceholder';
import { PersonSetup } from '@/components/persons/PersonSetup';
import { dropboxConfigured } from '@/lib/cloud/dropbox';
import { useEffect, useRef, useState } from 'react';
import type { Tier } from '@/types/job';
import { PRICING_PLANS, salesAreLive } from '@/types/pricing';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { usePhotoStore } from '@/hooks/usePhotoStore';
import { createClient } from '@/lib/supabase/client';
import { logBeta } from '@/lib/beta-client';
import { trackEv, mark } from '@/lib/events-client';

const DEFAULT_TIER: Tier = 'free';

export default function UploadPage() {
  const t = useTranslations('upload');
  const tp = useTranslations('pricing');
  const tNav = useTranslations('nav');
  const params = useParams();
  const router = useRouter();
  const locale = params.locale as string;
  useEffect(() => {
    logBeta('upload');
    mark('demo_start');
    trackEv('demo_start', locale);
  }, [locale]);
  // The tier decides how many photos may be uploaded, so it cannot stay pinned
  // to "free": a tester who unlocked 1,000 was still told 250 and stopped
  // there. Read from the account's beta grant; falls back to free while the
  // lookup is in flight or when there is none.
  const [currentTier, setCurrentTier] = useState<Tier>(DEFAULT_TIER);
  // Two different things since 2026-08-27, and they must not be confused:
  //
  // `needsAccount` is the hard rule — a permanent account required before ANY
  // analysis runs. It is off by default now (ANALYSIS_REQUIRES_ACCOUNT), but
  // the gate stays in the code because turning it back on must not need a
  // rewrite. When it is on, gating the drop zone is still right: the server
  // only refuses at /api/jobs, i.e. after up to 250 photos have been
  // processed, which on a slow machine is ten minutes of work ending in an
  // error.
  //
  // `downloadNeedsAccount` is the normal case: analysing and seeing the result
  // are free and need nobody's address (terms § 3), the ZIP download needs an
  // account. That is a notice here, not a barrier — but it has to appear
  // BEFORE the work, not as a surprise on the results page.
  const [needsAccount, setNeedsAccount] = useState(false);
  const [downloadNeedsAccount, setDownloadNeedsAccount] = useState(false);
  // Today's remaining allowance for this connection (beta caps), null = no cap
  // or unknown. Shown before the picker when it would bite, and as a warning
  // once more photos are selected than can be analysed today — instead of the
  // same news arriving as an alert after the whole upload (seen 2026-09-20).
  const [remainingToday, setRemainingToday] = useState<number | null>(null);
  // The beta grant's pot (lib/grant.ts): what is left of it and until when. When
  // present it replaces the per-connection reading above as the thing that
  // limits this run — the server does not count a grant job per connection.
  const [grant, setGrant] = useState<{
    total: number;
    remaining: number;
    expiresAt: string;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const policy = await fetch('/api/access-policy', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        const supabase = createClient();
        const {
          data: { user },
        } = await supabase.auth.getUser();
        const registered = !!user && !user.is_anonymous;
        // Fail open on a policy lookup error: the server still refuses the job,
        // so the worst case is the old behaviour, not an unguarded upload.
        if (!cancelled && typeof policy?.remainingToday === 'number') {
          setRemainingToday(policy.remainingToday);
        }
        if (!cancelled && policy?.grant && typeof policy.grant.remaining === 'number') {
          setGrant({
            total: Number(policy.grant.total),
            remaining: Number(policy.grant.remaining),
            expiresAt: String(policy.grant.expiresAt),
          });
        }
        if (!cancelled && policy?.accountRequired === true && !registered) {
          setNeedsAccount(true);
          // `account_gate_shown` is NOT fired here any more. It now marks the
          // place where an account is actually demanded — the ZIP download on
          // the results page. Firing it here as well would double-count the
          // same visitor and make the ratio unreadable.
        } else if (!cancelled && !registered) {
          // Analysis is open; only the download will ask. Say so up front.
          setDownloadNeedsAccount(true);
        }
        // The tier comes from the ACTIVE grant only. Until 2026-11-13 it was read
        // from profiles.beta_grant_tier, which keeps its value after the 30 days
        // run out: the page then accepted 298 photos for a "large" grant that
        // had expired, the server (lib/grant.ts) rightly saw no grant, created
        // an unpaid job and refused the analysis with 402. Same source as the
        // server now, so both sides agree on the limit.
        const granted = policy?.grant?.tier as Tier | null | undefined;
        if (!cancelled && registered && granted && PRICING_PLANS.some((p) => p.tier === granted)) {
          setCurrentTier(granted);
        }
      } catch {
        /* keep the free default — the server enforces the real limit anyway */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const [showDropbox, setShowDropbox] = useState(false);
  const [failedCopied, setFailedCopied] = useState(false);
  // Hidden picker behind "select photos again" for unreadable files.
  const reselectInputRef = useRef<HTMLInputElement>(null);
  const setPhotosFromUpload = usePhotoStore((s) => s.setPhotosFromUpload);

  const plan = PRICING_PLANS.find((p) => p.tier === currentTier)!;
  // With a grant, what is left of the pot — not the tier's full size: a second
  // session must not be offered photos the first one already used up.
  const maxPhotos = grant ? grant.remaining : plan.photoLimit;
  // Free for everyone during the beta — deliberately, to see how testers use
  // it. Paid-tier-only once sales start (AGB § 5 / plan § 7b, Auflage 1). The
  // switch is the same one that turns on checkout, not a second flag someone
  // has to remember to flip separately.
  const personSearchAvailable = currentTier !== 'free' || !salesAreLive();

  const { photos, isProcessing, processedCount, totalCount, addFiles, removePhoto, retryFailed, failedCount, clearAll, error, notice, skippedNonImages } =
    useUpload({ maxPhotos, locale });
  // Development only: lets an automated test hand over files together with
  // file handles, which no script can obtain through the OS dialog. Not part
  // of a production build (NODE_ENV is inlined there as "production").
  useEffect(() => {
    if (process.env.NODE_ENV !== 'development') return;
    (window as unknown as { __uploadTest?: unknown }).__uploadTest = { addFiles };
  }, [addFiles]);

  // Failed photos, split by what the user can do about them (see the notices).
  const waitingCount = photos.filter((p) => p.status === 'error' && p.waiting).length;
  const finalFailed = photos.filter((p) => p.status === 'error' && !p.waiting);
  const finalUnreadable = finalFailed.filter((p) => p.unreadable).length;
  const needsReselect = finalFailed.some((p) => p.unreadable && !p.handle);
  // Keep the screen on while photos are being prepared — see useWakeLock.
  useWakeLock(isProcessing);
  // Photos exist only in this tab: ask before a reload/close throws them away.
  useLeaveGuard(totalCount > 0 || photos.length > 0);
  // Only for the background notice below — this does NOT gate "Weiter". The
  // embeddings survive the navigation (they write back through the store) and
  // only have to be complete before the analysis runs, so the wait sits on
  // "Analysieren" in /configure instead, where choosing criteria and waiting
  // for Gemini has already absorbed most of it.
  const embeddingsPending = usePhotoStore((s) => s.embeddingsPending);

  const readyCount = photos.filter((p) => p.status === 'ready').length;
  const canContinue = readyCount > 0 && !isProcessing;

  const goToConfigure = () => {
    setPhotosFromUpload(photos);
    router.push(`/${locale}/app/configure`);
  };

  // Reusable continue button — rendered twice on the upload page (above the
  // grid and below it) so it stays reachable when many photos are present.
  const continueButton = (
    <button
      disabled={!canContinue}
      onClick={goToConfigure}
      className={`rounded-full px-6 py-2.5 text-sm font-semibold transition-colors ${
        canContinue
          ? 'bg-indigo-600 text-white hover:bg-indigo-700'
          : 'bg-zinc-200 text-zinc-400 cursor-not-allowed dark:bg-zinc-800 dark:text-zinc-600'
      }`}
    >
      {t('continue')} ({readyCount})
    </button>
  );

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      {/* Simple header */}
      <header className="border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8 flex items-center justify-between h-14">
          <Link href="/" className="text-lg font-bold text-indigo-600">
            {brandName(locale)}
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 sm:px-6 lg:px-8 py-8">
        <h1 className="text-2xl font-bold text-zinc-900 dark:text-zinc-100">{t('title')}</h1>

        {/* Tier indicator. Hidden behind the account gate: an allowance printed
            above a barrier reads as an offer that the next line takes back, and
            the number is not the reader's yet — the tier follows from the beta
            grant on the account they still have to create. */}
        {!needsAccount && (
          <div className="mt-2 text-sm text-zinc-500">
            {/* Both need the locale explicitly: without it the server formats in
                en-US and the browser in the user's own locale, which is a
                hydration mismatch and costs this page every click handler.
                See the note in app/pricing. */}
            {/* The tier name, not its price: a granted tier was not paid for, and
                putting "7,99 €" above someone's free allowance invites the
                question of when they will be charged. */}
            {plan.tier === 'free'
              ? tp('freeTitle')
              : plan.tier === 'small'
                ? tp('small')
                : plan.tier === 'medium'
                  ? tp('medium')
                  : tp('large')}{' '}
            &middot; {t('allowance', { photos: (grant ? grant.total : maxPhotos).toLocaleString(locale) })}
          </div>
        )}

        {/* Drop zone — replaced by the account gate when registration is required,
            so nobody uploads hundreds of photos before learning they cannot run. */}
        {needsAccount ? (
          <div className="mt-6 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-5 py-6 text-center">
            <h2 className="text-base font-medium text-zinc-900 dark:text-zinc-100">
              {t('accountGateTitle')}
            </h2>
            <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
              {t('accountGateBody')}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
              <Link
                href={`/${locale}/auth/register?next=${encodeURIComponent(`/${locale}/app/upload`)}`}
                className="rounded-full bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-700 transition-colors"
              >
                {tNav('register')}
              </Link>
              <Link
                href={`/${locale}/auth/login?next=${encodeURIComponent(`/${locale}/app/upload`)}`}
                className="rounded-full border border-zinc-300 dark:border-zinc-600 px-5 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                {tNav('login')}
              </Link>
            </div>
          </div>
        ) : (
          <>
            {/* Reference persons come BEFORE the drop zone, and that order is
                the whole point: the upload has to know whether to run the face
                pass, and the person search may only start after the user asked
                for it (§ 3 rule 1). Collapsed by default — most runs do not use
                it, and it must not push the drop zone below the fold.
                Locked once the first photo is queued, because those photos have
                already been processed under the old setting. */}
            <div className="mt-6">
              <PersonSetup locked={totalCount > 0} available={personSearchAvailable} />
            </div>

            {/* Only when the cap would actually constrain this run: a note
                nobody needs is noise, and most visitors never get near it. */}
            {grant && (
              <p className="mt-4 rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300">
                {grant.remaining > 0
                  ? t('grantNote', {
                      remaining: grant.remaining.toLocaleString(locale),
                      total: grant.total.toLocaleString(locale),
                      date: new Date(grant.expiresAt).toLocaleDateString(locale, {
                        day: 'numeric',
                        month: 'long',
                        year: 'numeric',
                      }),
                    })
                  : t('grantEmpty', { total: grant.total.toLocaleString(locale) })}
              </p>
            )}
            {remainingToday != null && remainingToday < maxPhotos && totalCount === 0 && (
              <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                {grant
                  ? t('allowanceGlobal', { remaining: remainingToday })
                  : t('allowanceNote', { remaining: remainingToday })}
              </p>
            )}
            <div className="mt-4">
              <DropZone
                onFiles={addFiles}
                maxPhotos={maxPhotos}
                disabled={isProcessing && totalCount >= maxPhotos}
              />
            </div>
            {remainingToday != null && totalCount > remainingToday && (
              <p
                role="alert"
                className="mt-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200"
              >
                {grant
                  ? t('allowanceGlobal', { remaining: remainingToday })
                  : t('allowanceExceeded', { count: totalCount, remaining: remainingToday })}
              </p>
            )}

            {/* Said here, before any work is done — a download that turns out
                to need an account only once the result is on screen is exactly
                the surprise this notice exists to prevent. Deliberately a
                notice and not a barrier: analysing and seeing the result are
                the free service in full. */}
            {downloadNeedsAccount && (
              <p className="mt-3 flex items-start gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <span aria-hidden="true">💾</span>
                <span>
                  {t.rich('downloadNeedsAccountNote', {
                    strong: (chunks) => (
                      <strong className="font-semibold text-zinc-700 dark:text-zinc-200">{chunks}</strong>
                    ),
                  })}
                </span>
              </p>
            )}
          </>
        )}

        {/* The browser only holds a reference to each file, so the originals must
            stay put until the download. Said here, before the upload, because
            afterwards it can only be reported as damage (results page). */}
        {!needsAccount && (
          <p className="mt-3 flex items-start gap-2 text-xs text-zinc-500 dark:text-zinc-400">
            <span aria-hidden="true">📁</span>
            <span>{t('keepFilesNote')}</span>
          </p>
        )}

        {/* Cloud import */}
        {!needsAccount && dropboxConfigured() && (
          <div className="mt-3 flex items-center gap-2">
            <span className="text-xs text-zinc-400">{t('orImportFrom')}</span>
            <button
              onClick={() => setShowDropbox(true)}
              className="rounded-full border border-zinc-300 dark:border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
            >
              {t('importDropbox')}
            </button>
          </div>
        )}

        {showDropbox && (
          <DropboxImport
            onClose={() => setShowDropbox(false)}
            onImport={(files) => {
              addFiles(files);
              setShowDropbox(false);
            }}
          />
        )}

        {!needsAccount && <CloudIntentPlaceholder locale={locale} />}

        {/* Error message */}
        {error && (
          <div className="mt-4 p-3 rounded-lg bg-red-50 text-red-700 text-sm dark:bg-red-900/20 dark:text-red-400">
            {error}
          </div>
        )}

        {notice && (
          <div className="mt-4 p-3 rounded-lg bg-zinc-50 text-zinc-600 text-sm dark:bg-zinc-800/50 dark:text-zinc-300">
            {notice}
          </div>
        )}
        {/* Phones freeze a page that is not visible — say so while it matters.
            isProcessing is false during server rendering, so this never
            causes a hydration mismatch. */}
        {isProcessing && isMobileDevice() && (
          <div className="mt-4 p-3 rounded-lg bg-amber-50 text-amber-800 text-sm dark:bg-amber-900/20 dark:text-amber-300">
            {t('mobileKeepOpenUpload')}
          </div>
        )}
        {skippedNonImages > 0 && (
          <div className="mt-4 p-3 rounded-lg bg-zinc-50 text-zinc-600 text-sm dark:bg-zinc-800/50 dark:text-zinc-300">
            {t('nonImagesSkipped', { count: skippedNonImages })}
          </div>
        )}

        {/* Progress bar */}
        <UploadProgress
          processedCount={processedCount}
          totalCount={totalCount}
          failedCount={failedCount}
          isProcessing={isProcessing}
          pendingEmbeddings={embeddingsPending}
        />

        {/* Photos waiting for an automatic re-read (NotReadableError — another
            program still writing or holding them; useUpload). A calm note, not
            an error: in Chrome/Edge they usually go through by themselves. */}
        {waitingCount > 0 && (
          <div className="mt-4 p-3 rounded-lg bg-indigo-50 text-indigo-900 text-sm leading-relaxed dark:bg-indigo-900/20 dark:text-indigo-200">
            {t('unreadableWaiting', { count: waitingCount })}
          </div>
        )}

        {/* Photos that finally failed. ONE button, chosen by the app (product
            owner, 2026-12-12: users must not have to tell the cases apart, and
            must never be asked to re-collect photos from several folders when
            it can be avoided):
            - "retry" whenever it can help — always in Chrome/Edge, where a
              retry reads the file as it is on disk now (utils/fileHandles.ts);
            - "select again" only where retrying cannot help: a browser without
              file handles and a file it could not read. Selecting again
              replaces the failed entries (useUpload addFiles). */}
        {finalFailed.length > 0 && !isProcessing && (
          <div className="mt-4 p-3 rounded-lg bg-amber-50 text-amber-800 text-sm dark:bg-amber-900/20 dark:text-amber-300">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <span>{t('someFailed', { count: finalFailed.length })}</span>
              {needsReselect ? (
                <button
                  type="button"
                  onClick={() => reselectInputRef.current?.click()}
                  className="self-start sm:self-auto rounded-full bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 transition-colors"
                >
                  {t('reselectFailed')}
                </button>
              ) : (
                <button
                  onClick={retryFailed}
                  className="self-start sm:self-auto rounded-full bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 transition-colors"
                >
                  {t('retryFailed', { count: finalFailed.length })}
                </button>
              )}
            </div>
            {finalUnreadable > 0 && (
              <p className="mt-2 leading-relaxed">
                {needsReselect
                  ? t('unreadableExplain', { count: finalUnreadable })
                  : t('unreadableFinal', { count: finalUnreadable })}
              </p>
            )}
            <input
              ref={reselectInputRef}
              type="file"
              accept="image/jpeg,image/png,image/heic,image/heif,image/webp,.jpg,.jpeg,.png,.heic,.heif,.webp"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            {/* By file name, so the owner can find them in the folder. The
                browser's own reason is the tooltip. */}
            <details className="mt-2">
              <summary className="cursor-pointer underline">{t('failedShow')}</summary>
              <ul className="mt-2 max-h-60 overflow-auto font-mono text-xs">
                {finalFailed.map((p) => (
                  <li key={p.id} title={p.error ?? undefined}>
                    {p.filename}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="mt-2 rounded-full border border-amber-400 px-3 py-1 text-xs"
                onClick={() => {
                  try {
                    void navigator.clipboard.writeText(finalFailed.map((p) => p.filename).join('\n'));
                    setFailedCopied(true);
                  } catch {
                    /* clipboard blocked — the list is selectable on screen */
                  }
                }}
              >
                {failedCopied ? t('failedCopied') : t('failedCopy')}
              </button>
            </details>
          </div>
        )}

        {/* Top continue button — visible as soon as photos exist, so it stays
            reachable when the grid below grows long. */}
        {photos.length > 0 && (
          <div className="mt-4 flex justify-end">{continueButton}</div>
        )}

        {/* Photo grid */}
        <PhotoGrid photos={photos} onRemove={removePhoto} />

        {/* Bottom actions */}
        {photos.length > 0 && (
          <div className="mt-6 flex items-center justify-between">
            <button
              onClick={clearAll}
              className="text-sm text-zinc-500 hover:text-red-600 transition-colors"
            >
              {t('clearAll')}
            </button>
            {continueButton}
          </div>
        )}
      </main>
    </div>
  );
}

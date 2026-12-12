'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations, useLocale } from 'next-intl';
import { mark, msSince, trackEv } from '@/lib/events-client';
import { formatEtaDuration } from '@/utils/eta';
import { canUseFileHandles, handlesFromDrop, pickFilesWithHandles } from '@/utils/fileHandles';

interface DropZoneProps {
  onFiles: (files: FileList | File[], handles?: (FileSystemFileHandle | null)[]) => void;
  maxPhotos: number;
  disabled?: boolean;
}

// Reported 2026-08-19: on mobile, confirming a large selection (e.g. 250
// photos from iCloud) in the native picker can take ~30s before the browser
// hands the files back — the OS has to materialise "optimised storage"
// originals first. Nothing in the page changes during that gap, so it looks
// frozen. This is a safety backstop for that wait; if the user genuinely
// cancelled and the browser doesn't support the 'cancel' event (below), the
// indicator clears itself instead of sticking around forever.
const PICKER_PENDING_TIMEOUT_MS = 90_000;

// Measured on iPhone 2026-08-29: 11 s for 100 photos, 28 s for 250 — ~110 ms
// each, and linear, so it scales straight into the larger tiers (1,000 photos
// ≈ 2 min). This is the OS reading the photo library, not our upload.
//
// Only meaningful on a phone. Picking files from a laptop's disk is close to
// instant, so the same warning there would predict minutes for something that
// takes a second — which is why the notice is gated on the phone check below
// rather than shown to everyone.
//
// Raised to 230 on 2026-11-15: in the installed app (PWA) the product owner
// waited about a minute for 263 photos — twice the earlier rate. Quoting the
// longer figure costs nothing; quoting too short a wait is what makes people
// tap again or give up.
const PICKER_HANDOFF_MS_PER_PHOTO = 230;

// A coarse pointer alone is not enough: a touchscreen laptop reports one while
// still picking files from a local disk in about a second. Requiring `hover:
// none` as well narrows it to devices with no mouse at all — phones and
// tablets, which is where the OS handoff is actually slow. Reported
// 2026-08-29: the notice showed on a Dell Latitude.
const PHONE_LIKE_QUERY = '(pointer: coarse) and (hover: none)';

/** Media-query subscription for the phone check below. */
function subscribeToPhoneLike(onChange: () => void): () => void {
  const mq = window.matchMedia?.(PHONE_LIKE_QUERY);
  if (!mq) return () => {};
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

export function DropZone({ onFiles, maxPhotos, disabled = false }: DropZoneProps) {
  const locale = useLocale();
  const t = useTranslations('upload');
  const tc = useTranslations('common');
  const [isDragging, setIsDragging] = useState(false);
  const [pickerPending, setPickerPending] = useState(false);
  // Phone only: a notice BEFORE the OS picker opens (2026-11-15). Once the
  // picker is up, iOS covers this page until the photos are handed over, so
  // nothing we show during that minute can be seen — the one-line hint under
  // the drop zone was not enough (product owner: "no feedback at all").
  const [hintOpen, setHintOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // A media query rather than a user-agent string: this is about the input
  // method, which is what actually predicts a slow handoff. Read through
  // useSyncExternalStore so the server snapshot is a plain `false` — the notice
  // simply is not rendered server-side — instead of setting state from an
  // effect and re-rendering.
  const isPhoneLike = useSyncExternalStore(
    subscribeToPhoneLike,
    () => window.matchMedia?.(PHONE_LIKE_QUERY).matches ?? false,
    () => false
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      if (disabled) return;
      // Copied now: the data transfer is emptied once this handler returns.
      const plain = Array.from(e.dataTransfer.files);
      if (plain.length === 0) return;
      // Chrome/Edge: file handles, so a file that cannot be read can be re-read
      // later as it is on disk then (utils/fileHandles.ts). Anything unexpected
      // — a folder in the drop, a handle missing — falls back to the plain
      // files, exactly as before.
      const withHandles = handlesFromDrop(e.dataTransfer);
      if (!withHandles) {
        onFiles(plain);
        return;
      }
      withHandles
        .then((r) => (r.files.length === plain.length ? onFiles(r.files, r.handles) : onFiles(plain)))
        .catch(() => onFiles(plain));
    },
    [onFiles, disabled]
  );

  // Opens the OS picker. Must run inside a user gesture (a tap), which both
  // callers are: the drop zone itself on a computer, the notice's button on a
  // phone.
  const openPicker = useCallback(() => {
    setHintOpen(false);
    setPickerPending(true);
    // Chrome/Edge on a computer: the same OS dialog, but it hands back file
    // handles as well (utils/fileHandles.ts, 2026-12-12). Everywhere else, and
    // if that dialog fails unexpectedly, the plain <input type="file">.
    if (canUseFileHandles()) {
      pickFilesWithHandles()
        .then((r) => {
          setPickerPending(false);
          if (r && r.files.length > 0) onFiles(r.files, r.handles);
        })
        .catch(() => inputRef.current?.click());
      return;
    }
    inputRef.current?.click();
  }, [onFiles]);

  const handleClick = useCallback(() => {
    if (disabled || hintOpen) return;
    // Start of the OS handoff — the gap between confirming a selection and the
    // browser receiving it. Measured 2026-08-29 on iPhone: 11 s for 100 photos,
    // 28 s for 250, i.e. ~110 ms per photo and linear, all of it inside iOS
    // before any of our code runs. useUpload reads this back on the
    // files_selected event so the gap is visible in /admin/stats rather than
    // only in a stopwatch — it is the part of the wait users are most likely to
    // abandon, and the one we cannot shorten.
    mark('picker_opened');
    // Sent as a real event too, not only kept as a local mark (2026-09-09).
    // The mark alone can only be read back on a selection that completed, so
    // it says nothing about the people who tapped and then backed out — and
    // that was exactly the unanswerable half of the 0 % entry rate in the
    // first campaign week. Pre-contract, so it carries attribution like every
    // step before `analysis_started` (see the firewall in events-client).
    trackEv('picker_opened', locale, {
      duration_since_demo_start_ms: msSince('demo_start'),
    });
    // Still counted on the tap, before the notice, so `picker_opened` keeps
    // meaning "tapped the drop zone" and stays comparable with earlier weeks.
    if (isPhoneLike) {
      setHintOpen(true);
      return;
    }
    openPicker();
  }, [disabled, hintOpen, isPhoneLike, locale, openPicker]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      setPickerPending(false);
      if (e.target.files && e.target.files.length > 0) {
        onFiles(e.target.files);
        // Reset input so the same files can be selected again
        e.target.value = '';
      }
    },
    [onFiles]
  );

  // The 'cancel' event (input type=file) fires when the user dismisses the
  // native picker without choosing anything. Supported in current Chrome,
  // Edge and Safari; where it isn't, PICKER_PENDING_TIMEOUT_MS below is the
  // fallback. Attached via a ref, not a JSX prop — 'cancel' has no React
  // synthetic event.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const onCancel = () => setPickerPending(false);
    input.addEventListener('cancel', onCancel);
    return () => input.removeEventListener('cancel', onCancel);
  }, []);

  useEffect(() => {
    if (!pickerPending) return;
    const timer = setTimeout(() => setPickerPending(false), PICKER_PENDING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pickerPending]);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handleClick}
      onKeyDown={(e) => e.key === 'Enter' && handleClick()}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`
        relative rounded-2xl border-2 border-dashed p-12 text-center cursor-pointer
        transition-colors duration-200
        ${disabled ? 'opacity-50 cursor-not-allowed' : ''}
        ${
          isDragging
            ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950'
            : 'border-blue-300 bg-blue-50/70 hover:border-indigo-400 dark:border-blue-700/60 dark:bg-blue-950/20 dark:hover:border-indigo-500'
        }
      `}
    >
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/heic,image/heif,image/webp,.jpg,.jpeg,.png,.heic,.heif,.webp"
        multiple
        onChange={handleChange}
        className="hidden"
        disabled={disabled}
      />
      {hintOpen && (
        // Clicks inside must not bubble to the drop zone, which would reopen
        // this notice instead of the picker.
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-4 cursor-default"
          onClick={(e) => {
            e.stopPropagation();
            setHintOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="picker-hint-title"
            className="w-full max-w-sm rounded-2xl bg-white dark:bg-zinc-900 p-6 text-left shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="picker-hint-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
              {t('pickerHintTitle')}
            </h2>
            <p className="mt-3 text-sm text-zinc-700 dark:text-zinc-300">
              {t('pickerHintBody', {
                photos: maxPhotos.toLocaleString(locale),
                duration: formatEtaDuration(maxPhotos * PICKER_HANDOFF_MS_PER_PHOTO, tc),
              })}
            </p>
            <p className="mt-2 text-sm text-zinc-500">{t('pickerHintComputer')}</p>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openPicker();
              }}
              className="mt-5 w-full rounded-full bg-indigo-600 px-5 py-3 text-sm font-semibold text-white hover:bg-indigo-700"
            >
              {t('pickerHintConfirm')}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setHintOpen(false);
              }}
              className="mt-2 w-full rounded-full px-5 py-2 text-sm text-zinc-500 hover:text-zinc-700"
            >
              {t('pickerHintCancel')}
            </button>
          </div>
        </div>
      )}
      {pickerPending ? (
        <>
          <div className="text-4xl mb-4 animate-pulse">⏳</div>
          <p className="text-lg font-medium text-zinc-700 dark:text-zinc-300">
            {t('dropzonePending')}
          </p>
          {/* Names iCloud and a half-minute wait — true on a phone, wrong on a
              laptop, where this state lasts a moment. Same gate as the notice. */}
          {isPhoneLike && (
            <>
              <p className="mt-2 text-sm text-zinc-500">{t('dropzonePendingHint')}</p>
              {/* The full estimate lives here, in the pending state — but a
                  one-line version also sits before the tap (below), and the
                  reason is a screenshot, not a theory.

                  History: this text was pre-tap from the start, moved into the
                  pending state on 2026-09-09 (a cold ad visitor was reading a
                  30-second wait warning as the third thing on the page), and
                  the move carried an explicit caveat that the pending state
                  might be unreachable during the wait it explains. On
                  2026-09-13 an iPhone screenshot settled it: while the OS
                  source sheet is up, iOS dims the page behind it and this
                  paragraph is barely legible; during the photo-library step
                  the page is covered entirely, and iOS shows its own progress
                  inside the picker. So the pending state only becomes readable
                  once the wait is already over. The original author's argument
                  was right — warning first is the only thing that reaches the
                  user before they tap.

                  The compromise is length, not placement: one short, calm
                  sentence before the tap (`pickerHandoffShort`), and the full
                  estimate with the tier-dependent number here for anyone who
                  looks back at the page.

                  The estimate follows the tier: at ~110 ms/photo the free 250 is
                  half a minute, but 1,000 is two minutes and 5,000 is nine, and
                  quoting the small number to someone on a large tier would set
                  them up for exactly the surprise this is meant to prevent. */}
              <p className="mt-3 text-xs text-zinc-400 dark:text-zinc-500">
                {t('pickerHandoffNotice', {
                  photos: maxPhotos.toLocaleString(locale),
                  duration: formatEtaDuration(maxPhotos * PICKER_HANDOFF_MS_PER_PHOTO, tc),
                })}
              </p>
            </>
          )}
        </>
      ) : (
        <>
          <div className="text-4xl mb-4">{isDragging ? '📥' : '📸'}</div>
          <p className="text-lg font-medium text-zinc-700 dark:text-zinc-300">
            {/* Two different sentences, not one compromise. "Fotos hierher
                ziehen oder klicken zum Auswählen" names a gesture a phone
                cannot perform and a verb ("klicken") phones do not use — and
                every upload-page visitor in the first campaign week was on a
                phone. Same media query as the handoff notice: it asks about the
                input method, which is the thing that decides which sentence is
                true. */}
            {isDragging
              ? t('dropzoneActive')
              : isPhoneLike
                ? t('dropzoneMobile')
                : t('dropzone')}
          </p>
          <p className="mt-2 text-sm text-zinc-500">
            {/* Locale passed explicitly — see the note in app/pricing: a bare
                toLocaleString formats differently on server and client and breaks
                hydration for the whole page. */}
            {t('supported', { limit: maxPhotos.toLocaleString(locale) })}
          </p>
          {/* One calm sentence, phone-only, before the tap — see the long
              comment in the pending branch for why it came back. Deliberately
              no number here: the number belongs to the tier and to the moment
              someone is actually waiting, not to a first glance. */}
          {isPhoneLike && (
            <p className="mt-2 text-sm text-zinc-500">
              {t('pickerHandoffShort')}
            </p>
          )}
        </>
      )}
    </div>
  );
}

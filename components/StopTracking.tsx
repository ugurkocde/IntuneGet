'use client';

import { useEffect, useRef } from 'react';
import { T } from 'gt-next';
import { useStopTracking } from '@/hooks/use-stop-tracking';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';

export function StopTracking({ wingetId, latestJobId, intuneAppId, count, split, disabled, open, setOpen, onSuccess }: {
  wingetId: string;
  latestJobId: string | null;
  intuneAppId?: string | null;
  count: number;
  split: boolean;
  disabled: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  onSuccess: (running: boolean) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const { stop, pending, error, clearError } = useStopTracking(wingetId, latestJobId, onSuccess);
  useEffect(() => {
    if (open && error && !pending) cancel.current?.focus();
  }, [open, error, pending]);
  return (
    <>
      <button type="button" ref={trigger} disabled={disabled || pending}
        className="my-2 rounded text-accent-cyan underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-accent-cyan disabled:opacity-50"
        onClick={() => { clearError(); setOpen(true); }}>
        <T>Stop tracking this app</T>
      </button>
      <AlertDialog open={open} onOpenChange={value => { if (!pending) setOpen(value); }}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto text-text-primary"
          onOpenAutoFocus={event => { event.preventDefault(); cancel.current?.focus(); }}
          onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
          <AlertDialogHeader>
            <AlertDialogTitle><T>Stop tracking this app in IntuneGet?</T></AlertDialogTitle>
            <AlertDialogDescription>
              <T>IntuneGet forgets the saved configuration, stops updating this app and removes it from Deployed by you. The app in Intune, its assignments and installed devices are not changed.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2 text-sm text-text-secondary">
            {count > 1 && <p><T>This covers all {count} Intune apps you deployed from this package.</T></p>}
            {split && <p><T>This covers the standard app and the Update Only app.</T></p>}
            <p><T>To deploy it again while the old app is still in Intune, choose Deploy as new app anyway in your selection.</T></p>
            {intuneAppId && <a className="inline-block text-accent-cyan underline" target="_blank" rel="noopener noreferrer"
              href={'https://intune.microsoft.com/#view/Microsoft_Intune_Apps/SettingsBlade/appId/' + encodeURIComponent(intuneAppId)}>
              <T>Open the app in Intune</T>
            </a>}
          </div>
          {error && <div role="alert" className="text-sm text-status-error">
            {error.message || (error.code === 'DEPLOYMENT_ACTIVE'
              ? <T>A deployment of this app is still in progress. Wait for it or cancel it in <a className="underline" href="/dashboard/deployments">Deployments</a>, then try again.</T>
              : error.code === 'CONFIGURATION_CHANGED'
                ? <T>This app was deployed again since you opened it. Close and open it again.</T>
                : error.code === 'REMOVAL_INCOMPLETE'
                  ? <T>Automatic updates are off, but the app could not be removed completely. Try again.</T>
                  : error.code === 'NETWORK'
                    ? <T>Could not confirm the result. Try again.</T>
                    : <T>Could not stop tracking this app. Nothing was changed. Try again.</T>)}
          </div>}
          <AlertDialogFooter>
            <AlertDialogCancel type="button" ref={cancel} disabled={pending}><T>Keep tracking</T></AlertDialogCancel>
            <AlertDialogAction type="button" disabled={pending} onClick={stop}>
              {pending ? <T>Stopping...</T> : <T>Stop tracking</T>}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

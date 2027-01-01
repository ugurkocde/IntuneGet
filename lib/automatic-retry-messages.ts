export const automaticRetryMessages = {
  checkout: 'The packaging files could not be downloaded. Nothing was changed in Intune. Retrying once automatically.',
  refusedCreate: 'Intune did not accept the new app yet. This can happen shortly after connecting a tenant. Nothing was created. Retrying once automatically in a few minutes.',
  beforeIntune: 'The build machine was lost before the app reached Intune. Retrying once automatically.',
  runnerLost: 'The build runner lost contact. Retrying once automatically.',
  runnerNotStarted: 'The build runner lost contact before any packaging step started. Retrying once automatically.',
} as const;

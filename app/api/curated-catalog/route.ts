import { NextResponse } from 'next/server';
import { CuratedCatalogError } from '@/lib/curated-catalog/core.mjs';
import { getCuratedCatalog } from '@/lib/curated-catalog/server';
import { buildCuratedCartItem } from '@/lib/curated-catalog/package';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { payload, entries } = getCuratedCatalog();
    return NextResponse.json({
      generatedAt: payload.generatedAt, expiresAt: payload.expiresAt,
      entries: entries.map(({ app, status, release }) => ({
        app: { id: app.id, wingetId: app.wingetId, installerType: app.installerType, name: app.name, publisher: app.publisher, channel: app.channel, category: app.category, homepage: app.homepage, architecture: app.architecture, scope: app.scope, locale: app.locale, autoUpdate: app.autoUpdate,
          licenceAttestation: app.licenceAttestation ?? null },
        status,
        release: release ? {
          id: release.id, version: release.candidate.version, approvedAt: release.approvedAt,
          installerSha256: release.installerSha256,
          sourceUrl: release.candidate.installerUrl,
          testedAt: release.evidence.qa.testedAt, testReportUrl: release.evidence.qa.reportUrl,
          securityReportUrl: release.evidence.security.reportUrl,
          signatureStatus: release.evidence.signature.status,
        } : null,
        cartItem: release ? buildCuratedCartItem(app, release) : null,
      })),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof CuratedCatalogError && error.code === 'CURATED_CATALOG_EXPIRED') {
      console.error('Curated catalog verification failed', 'CURATED_CATALOG_EXPIRED');
    } else {
      console.error('Curated catalog verification failed');
    }
    return NextResponse.json({ error: 'The curated catalog is temporarily unavailable. Please try again later.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

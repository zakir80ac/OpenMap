// REQ-UI-022 (ADR-079) — DOQL route: read-only SQL over the tenant's data, and saved queries.
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { DoqlView } from '@/components/doql/DoqlView';
import { getT, requireLocale } from '@/lib/i18n';

interface PageProps {
  params: Promise<{ locale: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const t = getT(await requireLocale(params));
  return { title: t('nav.doql') };
}

export default async function DoqlPage({ params }: PageProps): Promise<ReactNode> {
  await requireLocale(params);
  return <DoqlView />;
}

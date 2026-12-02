// REQ-UI-021 (ADR-078) — Reports route: the standard reports, their downloads and the scheduled exports.
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { ReportsView } from '@/components/reports/ReportsView';
import { getT, requireLocale } from '@/lib/i18n';

interface PageProps {
  params: Promise<{ locale: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const t = getT(await requireLocale(params));
  return { title: t('nav.reports') };
}

export default async function ReportsPage({ params }: PageProps): Promise<ReactNode> {
  await requireLocale(params);
  return <ReportsView />;
}

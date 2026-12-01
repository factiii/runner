import { z } from 'zod';

// The sites whose bug-report widget may file cards in a space
// (SpaceConfig.hostnames, read by helpers/siteReports.ts → originMatches).
// A bare host such as example.com: no scheme or path. "www." and a port are
// dropped, because the origin check compares host names only (and old
// domain-mapping rows such as localhost:3000 must not block saving the form).
const MAX_REPORT_SITES = 20;

export const reportSiteSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((host) => host.replace(/^www\./, '').replace(/:\d+$/, ''))
  .pipe(
    z
      .string()
      .regex(
        /^[a-z0-9-]+(\.[a-z0-9-]+)*$/,
        'Enter a site like example.com, without https:// or a path'
      )
  );

export const reportSitesSchema = z
  .array(reportSiteSchema)
  .max(MAX_REPORT_SITES)
  .transform((hosts) => [...new Set(hosts)]);

/** The settings field's text (one per line or comma-separated) as a list. */
export const splitReportSites = (text: string): string[] =>
  text.split(/[\s,]+/).filter(Boolean);

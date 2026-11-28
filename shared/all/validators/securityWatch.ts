import { z } from 'zod';

// The security watch's intake (.specs/security-watch.md): what the shared
// runner's `security-watch` job sends to `admin.securityFindings.report`.
// The repo's open Dependabot alerts (from `gh api`; only the fields the server
// keeps, zod drops the rest) and the production server's OS findings.

export const dependabotAlertSchema = z.object({
  number: z.number().int().positive(),
  dependency: z.object({
    package: z.object({
      ecosystem: z.string().max(50),
      name: z.string().max(300)
    }),
    manifest_path: z.string().max(500)
  }),
  security_advisory: z.object({
    // Checked, so the advisory link built from it is always a github.com one.
    ghsa_id: z.string().regex(/^GHSA(-[a-z0-9]{4}){3}$/),
    summary: z.string().max(1000)
  }),
  security_vulnerability: z.object({
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    first_patched_version: z
      .object({ identifier: z.string().max(100) })
      .nullable()
  })
});

export type DependabotAlert = z.infer<typeof dependabotAlertSchema>;

/** A pending OS security update on the prod server, or its update settings
 *  (unattended-upgrades off). */
export const osFindingSchema = z.object({
  package: z.string().regex(/^[a-z0-9][a-z0-9+.:-]{0,100}$/),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  summary: z.string().max(1000),
  fixedVersion: z.string().max(100).nullable()
});

export type OsFinding = z.infer<typeof osFindingSchema>;

export const securityFindingsReportSchema = z.object({
  alerts: z.array(dependabotAlertSchema).max(5000),
  os: z.array(osFindingSchema).max(5000)
});

/**
 * Shared admin auth for dashboard API routes.
 *
 * The implementation is edition-specific and lives behind the `@arth/ee-slots`
 * build-time alias: core is always open (loopback-only), the team edition checks
 * ARTH_ADMIN_TOKEN / an admin JWT (see ee/dashboard/slots.tsx). Callers import
 * from here and are unchanged.
 */

export { checkAdminAuth } from "@arth/ee-slots";

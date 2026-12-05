# Fidean Clinic Booking

A clean-room, Fidean-owned WordPress booking widget for Clinic SaaS.

## Requirements

- WordPress 6.2+
- PHP 7.4+
- A reachable Clinic SaaS public booking API
- A configured Clinic SaaS tenant slug

## Install

1. Upload `fidean-clinic-booking.zip` in **Plugins → Add New → Upload Plugin**.
2. Activate **Fidean Clinic Booking**.
3. Open **Settings → Fidean Booking**.
4. Enter the public Clinic SaaS HTTPS origin and tenant slug.
5. Add `[fidean_clinic_booking]` to a page.

The plugin uses WordPress as a server-side proxy. No staff token, database credential, SMTP credential, or SaaS admin token is stored in browser JavaScript.

## Booking behavior

- Public requests create planned appointments with status `requested`.
- Availability is re-evaluated by Clinic SaaS using the combined duration of all selected services.
- Patients can select one or more services in a single planned appointment; every service is resolved and validated server-side.
- Walk-in queue entries are never created.
- Patient and assigned Doctor notification jobs use the existing SaaS notification pipeline.
- The first version does not process payments or deposits.

## SaaS API contract

The plugin expects:

- `GET /api/public/booking/config?tenantSlug=...`
- `GET /api/public/booking/availability?...`
- `POST /api/public/booking`

See the Clinic SaaS route implementation in `src/routes/public-booking.ts`.

## Privacy and operations

The client site should publish its privacy notice and consent wording before collecting patient details. Do not put staff credentials or API keys into the shortcode, page content, or frontend JavaScript.

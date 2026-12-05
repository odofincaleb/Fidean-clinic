<?php
/**
 * Plugin Name: Fidean Clinic Booking
 * Description: Mobile-first appointment booking widget for Fidean Clinic SaaS.
 * Version: 0.1.2
 * Author: Fidean Technologies Limited
 * Requires at least: 6.2
 * Requires PHP: 7.4
 * License: GPL-2.0-or-later
 */

defined('ABSPATH') || exit;

define('FIDEAN_CLINIC_BOOKING_VERSION', '0.1.2');
define('FIDEAN_CLINIC_BOOKING_FILE', __FILE__);
define('FIDEAN_CLINIC_BOOKING_URL', plugin_dir_url(__FILE__));

function fidean_clinic_booking_defaults() {
    return array(
        'api_base_url' => '',
        'tenant_slug' => '',
        'accent_color' => '#176b87',
        'clinic_name' => 'Book an appointment',
    );
}

function fidean_clinic_booking_settings() {
    return wp_parse_args((array) get_option('fidean_clinic_booking_settings', array()), fidean_clinic_booking_defaults());
}

add_action('admin_menu', function () {
    add_options_page('Fidean Clinic Booking', 'Fidean Booking', 'manage_options', 'fidean-clinic-booking', 'fidean_clinic_booking_settings_page');
});

add_action('admin_init', function () {
    register_setting('fidean_clinic_booking', 'fidean_clinic_booking_settings', array(
        'sanitize_callback' => function ($input) {
            $input = is_array($input) ? $input : array();
            return array(
                'api_base_url' => esc_url_raw(trim((string) ($input['api_base_url'] ?? ''))),
                'tenant_slug' => sanitize_key($input['tenant_slug'] ?? ''),
                'accent_color' => sanitize_hex_color($input['accent_color'] ?? '') ?: '#176b87',
                'clinic_name' => sanitize_text_field($input['clinic_name'] ?? 'Book an appointment'),
            );
        },
    ));
});

function fidean_clinic_booking_settings_page() {
    if (!current_user_can('manage_options')) return;
    $settings = fidean_clinic_booking_settings();
    ?>
    <div class="wrap">
        <h1>Fidean Clinic Booking</h1>
        <p>Connect this website to the clinic’s public booking API. Never put a staff token or database credential here.</p>
        <form method="post" action="options.php">
            <?php settings_fields('fidean_clinic_booking'); ?>
            <table class="form-table" role="presentation">
                <tr><th><label for="fidean-api-base">Clinic SaaS API base URL</label></th><td><input id="fidean-api-base" class="regular-text" type="url" name="fidean_clinic_booking_settings[api_base_url]" value="<?php echo esc_attr($settings['api_base_url']); ?>" placeholder="https://clinic.example.com" required><p class="description">Use the public HTTPS origin only, without a trailing slash.</p></td></tr>
                <tr><th><label for="fidean-tenant-slug">Clinic tenant slug</label></th><td><input id="fidean-tenant-slug" class="regular-text" type="text" name="fidean_clinic_booking_settings[tenant_slug]" value="<?php echo esc_attr($settings['tenant_slug']); ?>" required></td></tr>
                <tr><th><label for="fidean-clinic-name">Widget heading</label></th><td><input id="fidean-clinic-name" class="regular-text" type="text" name="fidean_clinic_booking_settings[clinic_name]" value="<?php echo esc_attr($settings['clinic_name']); ?>"></td></tr>
                <tr><th><label for="fidean-accent">Accent colour</label></th><td><input id="fidean-accent" type="color" name="fidean_clinic_booking_settings[accent_color]" value="<?php echo esc_attr($settings['accent_color']); ?>"></td></tr>
            </table>
            <?php submit_button('Save booking settings'); ?>
        </form>
        <hr><p>Place <code>[fidean_clinic_booking]</code> on any page where patients should book.</p>
    </div>
    <?php
}

function fidean_clinic_booking_enqueue_assets() {
    wp_enqueue_style('fidean-clinic-booking', FIDEAN_CLINIC_BOOKING_URL . 'assets/booking.css', array(), FIDEAN_CLINIC_BOOKING_VERSION);
    wp_enqueue_script('fidean-clinic-booking', FIDEAN_CLINIC_BOOKING_URL . 'assets/booking.js', array(), FIDEAN_CLINIC_BOOKING_VERSION, true);
    wp_localize_script('fidean-clinic-booking', 'FideanClinicBooking', array(
        'restUrl' => esc_url_raw(rest_url('fidean-clinic-booking/v1')),
        'nonce' => wp_create_nonce('wp_rest'),
    ));
}

add_shortcode('fidean_clinic_booking', function ($atts) {
    $settings = fidean_clinic_booking_settings();
    if (!$settings['api_base_url'] || !$settings['tenant_slug']) {
        return current_user_can('manage_options') ? '<p class="fidean-booking-admin-notice">Configure Fidean Booking under Settings → Fidean Booking.</p>' : '';
    }
    fidean_clinic_booking_enqueue_assets();
    ob_start();
    ?>
    <section class="fidean-booking" style="--fidean-booking-accent: <?php echo esc_attr($settings['accent_color']); ?>" data-clinic-name="<?php echo esc_attr($settings['clinic_name']); ?>">
        <div class="fidean-booking__intro"><span class="fidean-booking__eyebrow">FIDEAN CLINIC</span><h2><?php echo esc_html($settings['clinic_name']); ?></h2><p>Choose a convenient time and send your appointment request in a few simple steps.</p></div>
        <form class="fidean-booking__form" novalidate>
            <div class="fidean-booking__progress" aria-hidden="true"><span class="is-active"></span><span></span><span></span></div>
            <div class="fidean-booking__error" role="alert" hidden></div>
            <div class="fidean-booking__step is-active" data-step="1">
                <h3>Choose your appointment</h3>
                <label>Branch<select name="branchId" required><option value="">Loading branches…</option></select></label>
                <label>Services <span class="optional">Select one or more</span><select name="serviceId" multiple required size="5"><option value="">Loading services…</option></select><span class="fidean-booking__service-summary" aria-live="polite">Select at least one service.</span></label>
                <label>Doctor<select name="doctorMemberId" required><option value="">Select a Doctor</option></select></label>
                <label>Preferred date<input name="date" type="date" required></label>
                <div class="fidean-booking__slots" hidden><span class="fidean-booking__label">Available times</span><div class="fidean-booking__slot-grid"></div></div>
                <button type="button" class="fidean-booking__next">Continue <span aria-hidden="true">→</span></button>
            </div>
            <div class="fidean-booking__step" data-step="2" hidden>
                <h3>Your details</h3>
                <label>First name<input name="firstName" autocomplete="given-name" required></label>
                <label>Last name<input name="lastName" autocomplete="family-name"></label>
                <label>Phone number<input name="phone" type="tel" autocomplete="tel" required></label>
                <label>Email address<input name="email" type="email" autocomplete="email" required></label>
                <label>Note <span class="optional">Optional</span><textarea name="notes" rows="3" maxlength="1000" placeholder="Anything the clinic should know before your visit?"></textarea></label>
                <input class="fidean-booking__website" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
                <div class="fidean-booking__actions"><button type="button" class="fidean-booking__back">Back</button><button type="submit" class="fidean-booking__submit">Request appointment</button></div>
            </div>
            <div class="fidean-booking__success" hidden role="status"><div class="fidean-booking__success-icon">✓</div><h3>Request received</h3><p>Your appointment request has been sent to the clinic. The clinic will review it and confirm your visit.</p><dl><dt>Reference</dt><dd data-confirmation-id></dd><dt>Requested time</dt><dd data-confirmation-time></dd></dl><button type="button" class="fidean-booking__reset">Make another request</button></div>
        </form>
    </section>
    <?php
    return ob_get_clean();
});

function fidean_clinic_booking_proxy_request($method, $path, $body = null) {
    $settings = fidean_clinic_booking_settings();
    $base = rtrim($settings['api_base_url'], '/');
    if (!$base || !$settings['tenant_slug']) return new WP_Error('booking_not_configured', 'Booking is not configured.');
    $args = array('method' => $method, 'timeout' => 20, 'headers' => array('Accept' => 'application/json'));
    if ($body !== null) {
        $args['headers']['Content-Type'] = 'application/json';
        $args['body'] = wp_json_encode($body);
    }
    return wp_remote_request($base . $path, $args);
}

function fidean_clinic_booking_proxy_response($response) {
    if (is_wp_error($response)) return new WP_Error('booking_upstream_unavailable', 'The booking service is temporarily unavailable.', array('status' => 502));
    $status = wp_remote_retrieve_response_code($response);
    $data = json_decode(wp_remote_retrieve_body($response), true);
    if (!is_array($data)) $data = array('ok' => false, 'error' => 'Invalid booking service response.');
    if ($status >= 400) return new WP_Error('booking_upstream_error', sanitize_text_field($data['error'] ?? 'Booking request could not be completed.'), array('status' => $status));
    return new WP_REST_Response($data, $status);
}

add_action('rest_api_init', function () {
    register_rest_route('fidean-clinic-booking/v1', '/config', array('methods' => 'GET', 'permission_callback' => '__return_true', 'callback' => function () {
        $settings = fidean_clinic_booking_settings();
        $response = fidean_clinic_booking_proxy_request('GET', '/api/public/booking/config?tenantSlug=' . rawurlencode($settings['tenant_slug']));
        return fidean_clinic_booking_proxy_response($response);
    }));
    register_rest_route('fidean-clinic-booking/v1', '/availability', array('methods' => 'GET', 'permission_callback' => '__return_true', 'callback' => function (WP_REST_Request $request) {
        $settings = fidean_clinic_booking_settings();
        $query = array('tenantSlug' => $settings['tenant_slug'], 'branchId' => sanitize_text_field($request->get_param('branchId')), 'doctorMemberId' => sanitize_text_field($request->get_param('doctorMemberId')), 'date' => sanitize_text_field($request->get_param('date')), 'serviceIds' => sanitize_text_field($request->get_param('serviceIds')));
        $response = fidean_clinic_booking_proxy_request('GET', '/api/public/booking/availability?' . http_build_query($query));
        return fidean_clinic_booking_proxy_response($response);
    }));
    register_rest_route('fidean-clinic-booking/v1', '/booking', array('methods' => 'POST', 'permission_callback' => '__return_true', 'callback' => function (WP_REST_Request $request) {
        $settings = fidean_clinic_booking_settings();
        $input = $request->get_json_params();
        $input = is_array($input) ? $input : array();
        $input['tenantSlug'] = $settings['tenant_slug'];
        $allowed = array('tenantSlug', 'branchId', 'doctorMemberId', 'serviceId', 'serviceIds', 'startsAt', 'firstName', 'lastName', 'phone', 'email', 'notes', 'website');
        $input = array_intersect_key($input, array_flip($allowed));
        $response = fidean_clinic_booking_proxy_request('POST', '/api/public/booking', $input);
        return fidean_clinic_booking_proxy_response($response);
    }));
});

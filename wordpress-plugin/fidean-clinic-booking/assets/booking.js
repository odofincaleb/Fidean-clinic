(() => {
  const boot = () => document.querySelectorAll('.fidean-booking').forEach((root) => {
    const form = root.querySelector('form');
    const state = { config: null, selectedSlot: null };
    const endpoint = (path, query = '') => `${FideanClinicBooking.restUrl}${path}${query}`;
    const fields = (name) => form.elements[name];
    const serviceSelect = () => fields('serviceId');
    const selectedServiceIds = () => Array.from(serviceSelect().selectedOptions).map((option) => option.value).filter(Boolean);
    const errorBox = root.querySelector('.fidean-booking__error');
    const showError = (message) => { errorBox.textContent = message; errorBox.hidden = !message; };
    const updateServiceSummary = () => {
      const selected = Array.from(serviceSelect().selectedOptions).filter((option) => option.value);
      root.querySelector('.fidean-booking__service-summary').textContent = selected.length ? `Selected: ${selected.map((option) => option.textContent).join(' · ')}` : 'Select at least one service.';
    };
    const setStep = (step) => {
      root.querySelectorAll('[data-step]').forEach((el) => { el.hidden = Number(el.dataset.step) !== step; el.classList.toggle('is-active', Number(el.dataset.step) === step); });
      root.querySelectorAll('.fidean-booking__progress span').forEach((el, i) => el.classList.toggle('is-active', i < step));
      showError('');
    };
    const getJson = async (url) => { const r = await fetch(url, { headers: { 'X-WP-Nonce': FideanClinicBooking.nonce } }); const d = await r.json(); if (!r.ok || d.ok === false) throw new Error(d.message || d.error || 'Unable to load booking options.'); return d; };
    const loadConfig = async () => {
      try {
        state.config = await getJson(endpoint('/config'));
        fields('branchId').innerHTML = '<option value="">Select a branch</option>' + state.config.branches.map((b) => `<option value="${b.id}">${escapeHtml(b.name)}</option>`).join('');
        serviceSelect().innerHTML = '<option value="" disabled>Select one or more services…</option>' + state.config.services.map((s) => `<option value="${s.id}">${escapeHtml(s.name)} · ${s.durationMinutes} min</option>`).join('');
        fields('doctorMemberId').innerHTML = '<option value="">Select a Doctor</option>' + state.config.doctors.map((d) => `<option value="${d.id}">${escapeHtml(d.name)}${d.specialization ? ` · ${escapeHtml(d.specialization)}` : ''}</option>`).join('');
        const today = new Date(); today.setMinutes(today.getMinutes() - today.getTimezoneOffset()); fields('date').min = today.toISOString().slice(0, 10); updateServiceSummary();
      } catch (e) { showError(e.message); }
    };
    const loadSlots = async () => {
      const branchId = fields('branchId').value, doctorMemberId = fields('doctorMemberId').value, date = fields('date').value, serviceIds = selectedServiceIds();
      const slotsBox = root.querySelector('.fidean-booking__slots'), grid = root.querySelector('.fidean-booking__slot-grid'); state.selectedSlot = null; grid.innerHTML = '';
      if (!branchId || !serviceIds.length || !doctorMemberId || !date) { slotsBox.hidden = true; return; }
      grid.innerHTML = '<span class="fidean-booking__loading">Checking availability…</span>'; slotsBox.hidden = false;
      try {
        const q = `?branchId=${encodeURIComponent(branchId)}&doctorMemberId=${encodeURIComponent(doctorMemberId)}&date=${encodeURIComponent(date)}&serviceIds=${encodeURIComponent(serviceIds.join(','))}`;
        const data = await getJson(endpoint('/availability', q));
        grid.innerHTML = data.slots.length ? data.slots.map((slot) => `<button type="button" class="fidean-booking__slot" data-starts-at="${slot.startsAt}">${new Date(slot.startsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</button>`).join('') : '<span class="fidean-booking__empty">No times are available for all selected services on this date.</span>';
        grid.querySelectorAll('.fidean-booking__slot').forEach((button) => button.addEventListener('click', () => { grid.querySelectorAll('.is-selected').forEach((el) => el.classList.remove('is-selected')); button.classList.add('is-selected'); state.selectedSlot = button.dataset.startsAt; }));
      } catch (e) { grid.innerHTML = ''; showError(e.message); }
    };
    const escapeHtml = (value) => String(value).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#039;', '"': '&quot;' }[c]));
    fields('branchId').addEventListener('change', loadSlots); fields('doctorMemberId').addEventListener('change', loadSlots); fields('date').addEventListener('change', loadSlots); serviceSelect().addEventListener('change', () => { updateServiceSummary(); loadSlots(); });
    root.querySelector('.fidean-booking__next').addEventListener('click', () => { if (!fields('branchId').value || !selectedServiceIds().length || !fields('doctorMemberId').value || !fields('date').value) { showError('Choose a branch, at least one service, a Doctor, and date to continue.'); return; } if (!state.selectedSlot) { showError('Choose an available time before continuing.'); return; } setStep(2); });
    root.querySelector('.fidean-booking__back').addEventListener('click', () => setStep(1));
    form.addEventListener('submit', async (event) => {
      event.preventDefault(); showError(''); const submit = root.querySelector('.fidean-booking__submit');
      if (!form.reportValidity()) return; if (!selectedServiceIds().length) { showError('Please select at least one service.'); setStep(1); return; } if (!state.selectedSlot) { showError('Please choose an available time.'); setStep(1); return; }
      submit.disabled = true; submit.textContent = 'Sending request…';
      const body = Object.fromEntries(new FormData(form).entries()); body.startsAt = state.selectedSlot; body.serviceIds = selectedServiceIds(); body.serviceId = body.serviceIds[0];
      try {
        const response = await fetch(endpoint('/booking'), { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': FideanClinicBooking.nonce }, body: JSON.stringify(body) }); const data = await response.json();
        if (!response.ok || data.ok === false) throw new Error(data.message || data.error || 'We could not submit your request.');
        root.querySelector('.fidean-booking__form').querySelectorAll('.fidean-booking__step, .fidean-booking__progress').forEach((el) => { el.hidden = true; }); const success = root.querySelector('.fidean-booking__success'); success.hidden = false; success.querySelector('[data-confirmation-id]').textContent = data.booking.id; success.querySelector('[data-confirmation-time]').textContent = new Date(data.booking.startsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
      } catch (e) { showError(e.message); } finally { submit.disabled = false; submit.textContent = 'Request appointment'; }
    });
    root.querySelector('.fidean-booking__reset').addEventListener('click', () => { form.reset(); state.selectedSlot = null; root.querySelector('.fidean-booking__success').hidden = true; setStep(1); loadConfig(); });
    loadConfig();
  });
  document.addEventListener('DOMContentLoaded', boot); if (document.readyState !== 'loading') boot();
})();

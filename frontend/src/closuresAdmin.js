const TIME_ZONE = 'Africa/Cairo';
const DAY_MS = 24 * 60 * 60 * 1000;

const partsFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});
const displayFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});

function makeElement(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function cairoParts(ms) {
  const parts = {};
  for (const part of partsFormat.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return parts;
}

function cairoOffset(ms) {
  const p = cairoParts(ms);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - (ms - (ms % 1000));
}

// Converts a datetime-local value ("YYYY-MM-DDTHH:MM", Cairo time) to an ISO
// UTC timestamp. Returns null for a time skipped by a clock change; for a
// repeated time it takes the earlier instant, like the server does.
function cairoLocalToIso(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;

  const [, year, month, day, hour, minute] = match;
  const guess = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
  const candidates = [...new Set([cairoOffset(guess - DAY_MS), cairoOffset(guess + DAY_MS)])]
    .map((offset) => guess - offset)
    .filter((ms) => {
      const p = cairoParts(ms);
      return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` === value;
    });

  return candidates.length === 0 ? null : new Date(Math.min(...candidates)).toISOString();
}

export function mountClosuresAdmin({ container, call, handleError, showNotice, clearMessages, isActive, onBookingsChanged }) {
  const section = document.createElement('section');
  section.className = 'bookings-card';

  section.innerHTML = `
    <div class="section-heading">
      <div>
        <h3>Closures</h3>
      </div>
      <button class="button secondary" type="button" data-open>Close a facility</button>
    </div>

    <form class="admin-panel" data-form hidden>
      <h4>Close a facility</h4>
      <p class="muted admin-help">
        Confirmed bookings inside the closure are cancelled and their residents are notified.
        Check the impact first. All times are Cairo time.
      </p>
      <div class="request-filters bookings-form">
        <label>
          Facility
          <select data-facility required></select>
        </label>
        <label>
          From
          <input type="datetime-local" step="60" data-start required />
        </label>
        <label>
          Until
          <input type="datetime-local" step="60" data-end required />
        </label>
      </div>
      <label class="admin-wide-field">
        Reason (shown to affected residents)
        <textarea maxlength="1000" rows="2" data-reason required></textarea>
      </label>
      <p class="submission-notice submission-warning" role="status" data-impact hidden></p>
      <div class="admin-actions">
        <button class="button secondary" type="button" data-check>Check impact</button>
        <button class="button secondary" type="submit" data-submit disabled>Close facility</button>
        <button class="button table-button" type="button" data-close>Cancel</button>
      </div>
    </form>

    <div class="request-filters">
      <label>
        Status
        <select data-status>
          <option value="ACTIVE">Active</option>
          <option value="CLEARED">Cleared</option>
          <option value="">All closures</option>
        </select>
      </label>
    </div>

    <p class="muted" role="status" data-message></p>

    <div class="table-scroll" data-table hidden>
      <table class="requests-table" aria-label="Closures">
        <thead>
          <tr>
            <th scope="col">Facility</th>
            <th scope="col">From</th>
            <th scope="col">Until</th>
            <th scope="col">Reason</th>
            <th scope="col">Status</th>
            <th scope="col">Action</th>
          </tr>
        </thead>
        <tbody data-rows></tbody>
      </table>
    </div>
  `;

  container.append(section);

  const find = (selector) => section.querySelector(selector);
  const form = find('[data-form]');
  const impactBox = find('[data-impact]');
  const submitButton = find('[data-submit]');
  const rows = find('[data-rows]');

  let checked = null;
  let listVersion = 0;

  function readForm() {
    const startAt = cairoLocalToIso(find('[data-start]').value);
    const endAt = cairoLocalToIso(find('[data-end]').value);

    if (!startAt || !endAt) {
      throw new Error('Enter a valid start and end time. Times skipped by a clock change cannot be used.');
    }

    return { facilityId: find('[data-facility]').value, startAt, endAt, reason: find('[data-reason]').value.trim() };
  }

  function resetImpact() {
    checked = null;
    impactBox.hidden = true;
    submitButton.disabled = true;
  }

  async function loadFacilityOptions() {
    try {
      const facilities = await call('/facilities');
      if (!isActive()) return;

      const active = facilities.filter((facility) => facility.status === 'ACTIVE');
      find('[data-facility]').replaceChildren(...active.map((facility) => {
        const option = makeElement('option', facility.name);
        option.value = facility.id;
        return option;
      }));
      find('[data-check]').disabled = active.length === 0;
    } catch (error) {
      if (isActive()) handleError(error);
    }
  }

  async function checkImpact() {
    clearMessages();
    resetImpact();

    let values;
    try {
      values = readForm();
    } catch (error) {
      handleError(error);
      return;
    }

    const query = new URLSearchParams({ facilityId: values.facilityId, startAt: values.startAt, endAt: values.endAt });

    try {
      const impact = await call(`/admin/facility-closures/impact?${query}`);
      if (!isActive()) return;

      if (impact.conflictsWithActiveClosure) {
        impactBox.textContent = 'This time overlaps an active closure of this facility. Clear that closure first or choose another time.';
        impactBox.hidden = false;
        return;
      }

      checked = { ...values, affectedBookingCount: impact.affectedBookingCount };
      impactBox.textContent = impact.affectedBookingCount === 0
        ? 'No bookings are affected.'
        : `This closure will cancel ${impact.affectedBookingCount} booking${impact.affectedBookingCount === 1 ? '' : 's'}.`;
      impactBox.hidden = false;
      submitButton.disabled = false;
    } catch (error) {
      if (isActive()) handleError(error);
    }
  }

  async function createClosure(event) {
    event.preventDefault();
    if (!checked) return;

    let values;
    try {
      values = readForm();
    } catch (error) {
      handleError(error);
      return;
    }

    const unchanged = ['facilityId', 'startAt', 'endAt', 'reason'].every((field) => values[field] === checked[field]);
    if (!unchanged) {
      resetImpact();
      handleError(new Error('The form changed after the impact check. Check the impact again.'));
      return;
    }

    const count = checked.affectedBookingCount;
    const question = count === 0
      ? 'Close this facility for the chosen time?'
      : `Close this facility and cancel ${count} booking${count === 1 ? '' : 's'}? This cannot be undone.`;
    if (!window.confirm(question)) return;

    clearMessages();
    submitButton.disabled = true;

    try {
      const body = { ...values };
      if (count > 0) body.confirmAffectedBookingCount = count;

      const closure = await call('/admin/facility-closures', { method: 'POST', body });
      if (!isActive()) return;

      showNotice(closure.cancelledBookingCount === 0
        ? 'Facility closed. No bookings were affected.'
        : `Facility closed. ${closure.cancelledBookingCount} booking${closure.cancelledBookingCount === 1 ? ' was' : 's were'} cancelled.`);
      form.hidden = true;
      form.reset();
      resetImpact();
      await Promise.all([loadClosures(), onBookingsChanged()]);
    } catch (error) {
      if (!isActive()) return;
      resetImpact();
      handleError(error);
    }
  }

  async function clear(closure, button) {
    const reason = window.prompt('Why is this closure being cleared early? (at least 3 characters)');
    if (reason === null) return;

    clearMessages();
    button.disabled = true;

    try {
      await call(`/admin/facility-closures/${encodeURIComponent(closure.id)}/clear`, {
        method: 'PATCH',
        body: { reason: reason.trim() }
      });
      if (!isActive()) return;

      showNotice(`Cleared the closure of ${closure.facilityName}. Bookings it cancelled stay cancelled.`);
      await loadClosures();
    } catch (error) {
      if (!isActive()) return;
      button.disabled = false;
      handleError(error);
    }
  }

  function closureRow(closure) {
    const row = makeElement('tr');
    const statusCell = makeElement('td');
    statusCell.append(makeElement(
      'span',
      closure.status === 'ACTIVE' ? 'Active' : 'Cleared',
      closure.status === 'ACTIVE' ? 'badge badge-cancelled' : 'badge badge-completed'
    ));

    const reasonCell = makeElement('td', closure.reason);
    if (closure.maintenanceRequestId) {
      reasonCell.append(makeElement('span', 'From a maintenance request', 'request-category'));
    }

    const actionCell = makeElement('td');
    if (closure.status === 'ACTIVE') {
      const button = makeElement('button', 'Clear', 'button table-button');
      button.type = 'button';
      button.setAttribute('aria-label', `Clear closure of ${closure.facilityName}`);
      button.addEventListener('click', () => clear(closure, button));
      actionCell.append(button);
    } else {
      actionCell.append(makeElement('span', '-', 'muted'));
    }

    row.append(
      makeElement('td', closure.facilityName),
      makeElement('td', displayFormat.format(new Date(closure.startAt))),
      makeElement('td', displayFormat.format(new Date(closure.endAt))),
      reasonCell,
      statusCell,
      actionCell
    );
    return row;
  }

  async function loadClosures() {
    const currentVersion = ++listVersion;
    const message = find('[data-message]');
    message.textContent = 'Loading closures...';

    const query = new URLSearchParams({ limit: '20' });
    const status = find('[data-status]').value;
    if (status) query.set('status', status);

    try {
      const data = await call(`/admin/facility-closures?${query}`);
      if (!isActive() || currentVersion !== listVersion) return;

      rows.replaceChildren(...data.closures.map(closureRow));
      find('[data-table]').hidden = data.closures.length === 0;
      message.textContent = data.closures.length === 0 ? 'No closures match this filter.' : '';
    } catch (error) {
      if (!isActive() || currentVersion !== listVersion) return;
      message.textContent = '';
      handleError(error);
    }
  }

  find('[data-open]').addEventListener('click', () => {
    clearMessages();
    form.hidden = false;
    resetImpact();
    loadFacilityOptions();
  });
  find('[data-close]').addEventListener('click', () => {
    form.hidden = true;
    resetImpact();
  });
  find('[data-check]').addEventListener('click', checkImpact);
  form.addEventListener('submit', createClosure);
  for (const selector of ['[data-facility]', '[data-start]', '[data-end]', '[data-reason]']) {
    find(selector).addEventListener('input', resetImpact);
  }
  find('[data-status]').addEventListener('change', loadClosures);

  loadClosures();

  return () => {
    listVersion++;
    section.remove();
  };
}

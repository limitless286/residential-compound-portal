const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT_DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function makeElement(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function hoursSummary(openingHours) {
  if (openingHours.length === 0) {
    return 'No opening hours set';
  }

  const first = openingHours[0];
  const sameEveryDay = openingHours.length === 7 &&
    openingHours.every((entry) => entry.opensAt === first.opensAt && entry.closesAt === first.closesAt);

  if (sameEveryDay) {
    return `Every day ${first.opensAt} - ${first.closesAt}`;
  }

  return openingHours
    .map((entry) => `${SHORT_DAY_NAMES[entry.dayOfWeek]} ${entry.opensAt} - ${entry.closesAt}`)
    .join(', ');
}

export function mountBookingsAdmin({ container, call, handleError, showNotice, clearMessages, isActive }) {
  const area = document.createElement('div');

  area.innerHTML = `
    <section class="bookings-card">
      <h3>Booking rules</h3>
      <p class="muted admin-help">These rules apply to bookings made after you save them.</p>
      <form class="request-filters bookings-form" data-policy-form>
        <label>
          Active bookings per unit
          <input type="number" min="1" max="10" step="1" data-max required />
        </label>
        <label>
          Days ahead residents can book
          <input type="number" min="1" max="90" step="1" data-advance required />
        </label>
        <label>
          Resident cancellation cutoff (minutes)
          <input type="number" min="0" max="1440" step="1" data-cutoff required />
        </label>
        <label>
          Allowed durations (minutes)
          <input type="text" inputmode="numeric" placeholder="60, 120" data-durations required />
        </label>
        <button class="button secondary" type="submit" data-policy-save>Save rules</button>
      </form>
    </section>

    <section class="bookings-card">
      <div class="section-heading">
        <div>
          <h3>Facilities</h3>
        </div>
        <button class="button secondary" type="button" data-new>New facility</button>
      </div>

      <form class="admin-panel" data-facility-form hidden>
        <h4 data-facility-form-title></h4>
        <div class="request-filters bookings-form">
          <label>
            Name
            <input type="text" maxlength="100" data-name required />
          </label>
          <label>
            Location
            <input type="text" maxlength="200" data-location required />
          </label>
          <label data-status-field>
            Status
            <select data-facility-status>
              <option value="ACTIVE">Active</option>
              <option value="INACTIVE">Inactive</option>
            </select>
          </label>
        </div>
        <label class="admin-wide-field">
          Description
          <textarea maxlength="1000" rows="3" data-description></textarea>
        </label>
        <div class="admin-actions">
          <button class="button secondary" type="submit" data-facility-save>Save facility</button>
          <button class="button table-button" type="button" data-facility-close>Close</button>
        </div>
      </form>

      <form class="admin-panel" data-hours-form hidden>
        <h4 data-hours-title></h4>
        <p class="muted admin-help">
          Changes apply to new bookings only. Existing bookings are kept; cancel them separately if needed.
        </p>
        <div class="hours-grid" data-hours-grid></div>
        <div class="admin-actions">
          <button class="button secondary" type="submit" data-hours-save>Save opening hours</button>
          <button class="button table-button" type="button" data-hours-close>Close</button>
        </div>
      </form>

      <p class="muted" role="status" data-facility-message></p>

      <div class="table-scroll" data-facility-table hidden>
        <table class="requests-table" aria-label="Facilities">
          <thead>
            <tr>
              <th scope="col">Facility</th>
              <th scope="col">Status</th>
              <th scope="col">Opening hours</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody data-facility-rows></tbody>
        </table>
      </div>
    </section>
  `;

  container.append(area);

  const find = (selector) => area.querySelector(selector);
  const facilityForm = find('[data-facility-form]');
  const hoursForm = find('[data-hours-form]');
  const hoursGrid = find('[data-hours-grid]');
  const facilityRows = find('[data-facility-rows]');

  let editing = null;
  let hoursFacility = null;
  let facilityVersion = 0;

  async function loadPolicy() {
    try {
      const policy = await call('/admin/booking-policies');
      if (!isActive()) return;

      find('[data-max]').value = String(policy.maxFutureBookingsPerUnit);
      find('[data-advance]').value = String(policy.advanceDays);
      find('[data-cutoff]').value = String(policy.cancellationCutoffMinutes);
      find('[data-durations]').value = policy.allowedDurationMinutes.join(', ');
    } catch (error) {
      if (isActive()) handleError(error);
    }
  }

  function readDurations(text) {
    return text
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  }

  async function savePolicy(event) {
    event.preventDefault();
    clearMessages();

    const button = find('[data-policy-save]');
    button.disabled = true;

    try {
      const policy = await call('/admin/booking-policies', {
        method: 'PUT',
        body: {
          maxFutureBookingsPerUnit: Number(find('[data-max]').value),
          advanceDays: Number(find('[data-advance]').value),
          cancellationCutoffMinutes: Number(find('[data-cutoff]').value),
          allowedDurationMinutes: readDurations(find('[data-durations]').value)
        }
      });
      if (!isActive()) return;

      find('[data-durations]').value = policy.allowedDurationMinutes.join(', ');
      showNotice('Booking rules saved.');
    } catch (error) {
      if (isActive()) handleError(error);
    } finally {
      if (isActive()) button.disabled = false;
    }
  }

  function closePanels() {
    facilityForm.hidden = true;
    hoursForm.hidden = true;
    editing = null;
    hoursFacility = null;
  }

  function openFacilityForm(facility) {
    closePanels();
    editing = facility;

    find('[data-facility-form-title]').textContent = facility ? `Edit ${facility.name}` : 'New facility';
    find('[data-name]').value = facility?.name ?? '';
    find('[data-location]').value = facility?.locationDescription ?? '';
    find('[data-description]').value = facility?.description ?? '';
    find('[data-facility-status]').value = facility?.status ?? 'ACTIVE';
    find('[data-status-field]').hidden = !facility;

    facilityForm.hidden = false;
    find('[data-name]').focus();
  }

  async function saveFacility(event) {
    event.preventDefault();
    clearMessages();

    const values = {
      name: find('[data-name]').value.trim(),
      locationDescription: find('[data-location]').value.trim(),
      description: find('[data-description]').value.trim()
    };

    let request;

    if (editing) {
      const changes = {};
      for (const [field, value] of Object.entries(values)) {
        if (value !== editing[field]) changes[field] = value;
      }
      const status = find('[data-facility-status]').value;
      if (status !== editing.status) changes.status = status;

      if (Object.keys(changes).length === 0) {
        showNotice('Nothing changed.');
        return;
      }

      request = call(`/admin/facilities/${encodeURIComponent(editing.id)}`, { method: 'PATCH', body: changes });
    } else {
      request = call('/admin/facilities', { method: 'POST', body: values });
    }

    const button = find('[data-facility-save]');
    button.disabled = true;

    try {
      const saved = await request;
      if (!isActive()) return;

      showNotice(editing ? `Saved ${saved.name}.` : `Created ${saved.name}. Set its opening hours so residents can book it.`);
      closePanels();
      await loadFacilities();
    } catch (error) {
      if (isActive()) handleError(error);
    } finally {
      if (isActive()) button.disabled = false;
    }
  }

  function openHoursForm(facility) {
    closePanels();
    hoursFacility = facility;
    find('[data-hours-title]').textContent = `Opening hours: ${facility.name}`;

    const byDay = new Map(facility.openingHours.map((entry) => [entry.dayOfWeek, entry]));

    hoursGrid.replaceChildren(...DAY_NAMES.map((dayName, dayOfWeek) => {
      const entry = byDay.get(dayOfWeek);
      const row = makeElement('div', undefined, 'hours-row');
      row.dataset.day = String(dayOfWeek);

      const openLabel = makeElement('label', undefined, 'hours-day');
      const open = document.createElement('input');
      open.type = 'checkbox';
      open.checked = Boolean(entry);
      open.dataset.open = '';
      openLabel.append(open, document.createTextNode(` ${dayName}`));

      const opensAt = document.createElement('input');
      opensAt.type = 'time';
      opensAt.value = entry?.opensAt ?? '08:00';
      opensAt.dataset.opensAt = '';
      opensAt.setAttribute('aria-label', `${dayName} opening time`);

      const closesAt = document.createElement('input');
      closesAt.type = 'time';
      closesAt.value = entry?.closesAt ?? '22:00';
      closesAt.dataset.closesAt = '';
      closesAt.setAttribute('aria-label', `${dayName} closing time`);

      const sync = () => {
        opensAt.disabled = !open.checked;
        closesAt.disabled = !open.checked;
      };
      open.addEventListener('change', sync);
      sync();

      row.append(openLabel, opensAt, makeElement('span', 'to', 'muted'), closesAt);
      return row;
    }));

    hoursForm.hidden = false;
  }

  async function saveHours(event) {
    event.preventDefault();
    clearMessages();

    const openingHours = [...hoursGrid.querySelectorAll('.hours-row')]
      .filter((row) => row.querySelector('[data-open]').checked)
      .map((row) => ({
        dayOfWeek: Number(row.dataset.day),
        opensAt: row.querySelector('[data-opens-at]').value,
        closesAt: row.querySelector('[data-closes-at]').value
      }));

    const facility = hoursFacility;
    const button = find('[data-hours-save]');
    button.disabled = true;

    try {
      await call(`/admin/facilities/${encodeURIComponent(facility.id)}/opening-hours`, {
        method: 'PUT',
        body: { openingHours }
      });
      if (!isActive()) return;

      showNotice(`Saved opening hours for ${facility.name}.`);
      closePanels();
      await loadFacilities();
    } catch (error) {
      if (isActive()) handleError(error);
    } finally {
      if (isActive()) button.disabled = false;
    }
  }

  async function toggleStatus(facility, button) {
    const activate = facility.status !== 'ACTIVE';
    const question = activate
      ? `Activate ${facility.name}? Residents will be able to see and book it.`
      : `Deactivate ${facility.name}? Residents will no longer see or book it. Existing bookings are kept.`;

    if (!window.confirm(question)) return;

    clearMessages();
    button.disabled = true;

    try {
      await call(`/admin/facilities/${encodeURIComponent(facility.id)}`, {
        method: 'PATCH',
        body: { status: activate ? 'ACTIVE' : 'INACTIVE' }
      });
      if (!isActive()) return;

      showNotice(activate ? `${facility.name} is now active.` : `${facility.name} is now inactive.`);
      await loadFacilities();
    } catch (error) {
      if (!isActive()) return;
      button.disabled = false;
      handleError(error);
    }
  }

  function facilityRow(facility) {
    const row = makeElement('tr');

    const nameCell = makeElement('td');
    nameCell.append(
      makeElement('strong', facility.name),
      makeElement('span', facility.locationDescription, 'request-category')
    );

    const statusCell = makeElement('td');
    statusCell.append(makeElement(
      'span',
      facility.status === 'ACTIVE' ? 'Active' : 'Inactive',
      facility.status === 'ACTIVE' ? 'badge badge-confirmed' : 'badge badge-completed'
    ));

    const hoursCell = makeElement('td', hoursSummary(facility.openingHours));

    const actions = makeElement('td', undefined, 'admin-row-actions');
    const buttons = [
      ['Edit', () => openFacilityForm(facility)],
      ['Opening hours', () => openHoursForm(facility)],
      [facility.status === 'ACTIVE' ? 'Deactivate' : 'Activate', (button) => toggleStatus(facility, button)]
    ];

    for (const [label, onClick] of buttons) {
      const button = makeElement('button', label, 'button table-button');
      button.type = 'button';
      button.setAttribute('aria-label', `${label}: ${facility.name}`);
      button.addEventListener('click', () => onClick(button));
      actions.append(button);
    }

    row.append(nameCell, statusCell, hoursCell, actions);
    return row;
  }

  async function loadFacilities() {
    const currentVersion = ++facilityVersion;
    const message = find('[data-facility-message]');
    message.textContent = 'Loading facilities...';

    try {
      const facilities = await call('/facilities');
      if (!isActive() || currentVersion !== facilityVersion) return;

      facilityRows.replaceChildren(...facilities.map(facilityRow));
      find('[data-facility-table]').hidden = facilities.length === 0;
      message.textContent = facilities.length === 0 ? 'No facilities yet. Create the first one.' : '';
    } catch (error) {
      if (!isActive() || currentVersion !== facilityVersion) return;
      message.textContent = '';
      handleError(error);
    }
  }

  find('[data-policy-form]').addEventListener('submit', savePolicy);
  find('[data-new]').addEventListener('click', () => openFacilityForm(null));
  facilityForm.addEventListener('submit', saveFacility);
  hoursForm.addEventListener('submit', saveHours);
  find('[data-facility-close]').addEventListener('click', closePanels);
  find('[data-hours-close]').addEventListener('click', closePanels);

  loadPolicy();
  loadFacilities();

  return () => {
    facilityVersion++;
    area.remove();
  };
}

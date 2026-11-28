import './bookings.css';
import { mountBookingsAdmin } from './bookingsAdmin.js';
import { mountClosuresAdmin } from './closuresAdmin.js';

const TIME_ZONE = 'Africa/Cairo';
const ADVANCE_DAYS = 7;
const PAGE_SIZE = 10;

const dateFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric'
});
const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
});
const isoDateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

const STATUS_LABELS = {
  CONFIRMED: ['Confirmed', 'badge badge-confirmed'],
  CANCELLED: ['Cancelled', 'badge badge-cancelled'],
  COMPLETED: ['Completed', 'badge badge-completed']
};

function cairoToday() {
  return isoDateFormat.format(new Date());
}

function addDays(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function timeRange(startAt, endAt) {
  return `${timeFormat.format(new Date(startAt))} - ${timeFormat.format(new Date(endAt))}`;
}

function makeElement(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function mountBookingsPage({ container, apiRequest, user, onUnauthorized }) {
  const isAdmin = user.role === 'ADMIN';
  const section = document.createElement('section');
  section.className = 'maintenance-section bookings-page';

  section.innerHTML = `
    <div class="section-heading">
      <div>
        <h2>Facility bookings</h2>
        <p class="muted" data-subtitle></p>
      </div>
    </div>

    <p class="error-message" role="alert" data-error hidden></p>
    <p class="submission-notice" role="status" data-notice hidden></p>

    <section class="bookings-card" data-book hidden>
      <h3>Book a facility</h3>
      <form class="request-filters bookings-form" data-search>
        <label>
          Facility
          <select data-facility required></select>
        </label>
        <label>
          Date
          <input type="date" data-date required />
        </label>
        <label>
          Duration
          <select data-duration>
            <option value="60">1 hour</option>
            <option value="120">2 hours</option>
          </select>
        </label>
        <button class="button secondary" type="submit" data-search-button>
          Show free times
        </button>
      </form>
      <p class="muted" role="status" data-slot-message></p>
      <div class="booking-slots" data-slots></div>
      <p class="muted bookings-hint">All times are Cairo time.</p>
    </section>

    <section class="bookings-card">
      <div class="section-heading">
        <div>
          <h3 data-list-title></h3>
        </div>
        <button class="button secondary" type="button" data-refresh>Refresh</button>
      </div>

      <div class="request-filters">
        <label>
          Status
          <select data-booking-status>
            <option value="">All bookings</option>
            <option value="CONFIRMED">Confirmed</option>
            <option value="CANCELLED">Cancelled</option>
            <option value="COMPLETED">Completed</option>
          </select>
        </label>
      </div>

      <p class="muted" role="status" data-list-message></p>

      <div class="table-scroll" data-table hidden>
        <table class="requests-table" data-table-element>
          <thead><tr data-head></tr></thead>
          <tbody data-rows></tbody>
        </table>
      </div>

      <div class="pagination">
        <button class="button secondary" type="button" data-previous>Previous</button>
        <span class="muted" data-page></span>
        <button class="button secondary" type="button" data-next>Next</button>
      </div>
    </section>
  `;

  container.append(section);

  const find = (selector) => section.querySelector(selector);
  const errorBox = find('[data-error]');
  const notice = find('[data-notice]');
  const facilitySelect = find('[data-facility]');
  const dateInput = find('[data-date]');
  const durationSelect = find('[data-duration]');
  const slotMessage = find('[data-slot-message]');
  const slotList = find('[data-slots]');
  const rows = find('[data-rows]');
  const previous = find('[data-previous]');
  const next = find('[data-next]');

  let active = true;
  let listVersion = 0;
  let slotVersion = 0;
  let offset = 0;
  let lastSearch = null;

  const columns = isAdmin
    ? ['Facility', 'Date', 'Time', 'Unit', 'Status', 'Action']
    : ['Facility', 'Date', 'Time', 'Status', 'Action'];

  find('[data-subtitle]').textContent = isAdmin
    ? 'See and manage every booking in the compound.'
    : 'Book shared facilities and manage your bookings.';
  find('[data-list-title]').textContent = isAdmin ? 'All bookings' : 'My bookings';
  find('[data-table-element]').setAttribute('aria-label', isAdmin ? 'All bookings' : 'My bookings');
  find('[data-head]').append(...columns.map((label) => {
    const cell = makeElement('th', label);
    cell.scope = 'col';
    return cell;
  }));

  function call(path, options = {}) {
    return apiRequest(path, { ...options, service: 'bookings' });
  }

  function clearMessages() {
    errorBox.hidden = true;
    notice.hidden = true;
  }

  function showNotice(text) {
    notice.textContent = text;
    notice.hidden = false;
  }

  function handleError(error) {
    if (error.status === 401) {
      onUnauthorized();
      return;
    }

    errorBox.textContent = error.message;
    errorBox.hidden = false;
  }

  async function loadFacilities() {
    try {
      const facilities = await call('/facilities');
      if (!active) return;

      facilitySelect.replaceChildren(...facilities.map((facility) => {
        const option = makeElement('option', facility.name);
        option.value = facility.id;
        return option;
      }));

      const hasFacilities = facilities.length > 0;
      find('[data-search-button]').disabled = !hasFacilities;
      slotMessage.textContent = hasFacilities
        ? 'Choose a facility, a date and a duration.'
        : 'No facilities are available for booking yet.';
    } catch (error) {
      if (active) handleError(error);
    }
  }

  async function searchSlots() {
    const currentVersion = ++slotVersion;
    const search = {
      facilityId: facilitySelect.value,
      facilityName: facilitySelect.selectedOptions[0]?.textContent ?? '',
      date: dateInput.value,
      durationMinutes: durationSelect.value
    };

    if (!search.facilityId || !search.date) return;

    lastSearch = search;
    slotList.replaceChildren();
    slotMessage.textContent = 'Looking for free times...';

    const query = new URLSearchParams({ date: search.date, durationMinutes: search.durationMinutes });

    try {
      const data = await call(`/facilities/${encodeURIComponent(search.facilityId)}/availability?${query}`);
      if (!active || currentVersion !== slotVersion) return;

      slotList.replaceChildren(...data.slots.map((slot) => {
        const button = makeElement('button', timeRange(slot.startAt, slot.endAt), 'button slot-button');
        button.type = 'button';
        button.setAttribute('aria-label', `Book ${search.facilityName}, ${timeRange(slot.startAt, slot.endAt)}`);
        button.addEventListener('click', () => book(search, slot, button));
        return button;
      }));

      slotMessage.textContent = data.slots.length === 0
        ? 'No free times on this day. Try another date or duration.'
        : `${data.slots.length} free time${data.slots.length === 1 ? '' : 's'} on ${dateFormat.format(new Date(data.slots[0].startAt))}. Choose one to book.`;
    } catch (error) {
      if (!active || currentVersion !== slotVersion) return;
      slotMessage.textContent = '';
      handleError(error);
    }
  }

  async function book(search, slot, button) {
    const when = `${dateFormat.format(new Date(slot.startAt))}, ${timeRange(slot.startAt, slot.endAt)}`;

    if (!window.confirm(`Book ${search.facilityName} on ${when}?`)) return;

    clearMessages();
    button.disabled = true;

    try {
      await call('/bookings', {
        method: 'POST',
        body: { facilityId: search.facilityId, startAt: slot.startAt, endAt: slot.endAt }
      });
      if (!active) return;

      showNotice(`Booked ${search.facilityName} on ${when}.`);
      offset = 0;
      await Promise.all([searchSlots(), loadBookings()]);
    } catch (error) {
      if (!active) return;
      handleError(error);
      await searchSlots();
    }
  }

  async function cancel(booking, button) {
    let body;

    if (isAdmin) {
      const reason = window.prompt('Why is this booking being cancelled? The reason is saved with the booking.');
      if (reason === null) return;
      if (!reason.trim()) {
        handleError(new Error('A reason is required to cancel a booking.'));
        return;
      }
      body = { reason: reason.trim() };
    } else if (!window.confirm('Cancel this booking?')) {
      return;
    }

    clearMessages();
    button.disabled = true;

    try {
      await call(`/bookings/${encodeURIComponent(booking.id)}/cancel`, { method: 'PATCH', body });
      if (!active) return;

      showNotice(`Cancelled the booking for ${booking.facilityName} on ${dateFormat.format(new Date(booking.startAt))}.`);
      await Promise.all([loadBookings(), lastSearch ? searchSlots() : null]);
    } catch (error) {
      if (!active) return;
      button.disabled = false;
      handleError(error);
    }
  }

  function bookingRow(booking) {
    const row = makeElement('tr');
    const start = new Date(booking.startAt);
    const [label, badgeClass] = STATUS_LABELS[booking.status] ?? [booking.status, 'badge badge-closed'];

    const statusCell = makeElement('td');
    statusCell.append(makeElement('span', label, badgeClass));

    if (booking.status === 'CANCELLED' && booking.cancellationReason) {
      statusCell.append(makeElement('span', booking.cancellationReason, 'request-category'));
    }

    const actionCell = makeElement('td');
    if (booking.status === 'CONFIRMED' && new Date(booking.endAt).getTime() > Date.now()) {
      const button = makeElement('button', 'Cancel', 'button table-button');
      button.type = 'button';
      button.setAttribute('aria-label', `Cancel ${booking.facilityName} on ${dateFormat.format(start)}`);
      button.addEventListener('click', () => cancel(booking, button));
      actionCell.append(button);
    } else {
      actionCell.append(makeElement('span', '-', 'muted'));
    }

    const cells = [
      makeElement('td', booking.facilityName),
      makeElement('td', dateFormat.format(start)),
      makeElement('td', timeRange(booking.startAt, booking.endAt))
    ];

    if (isAdmin) {
      cells.push(makeElement('td', booking.unitId.slice(0, 8), 'booking-unit'));
    }

    cells.push(statusCell, actionCell);
    row.append(...cells);
    return row;
  }

  async function loadBookings() {
    const currentVersion = ++listVersion;
    const listMessage = find('[data-list-message]');

    previous.disabled = true;
    next.disabled = true;
    listMessage.textContent = 'Loading bookings...';

    const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
    const status = find('[data-booking-status]').value;
    if (status) query.set('status', status);

    try {
      const data = await call(`/bookings?${query}`);
      if (!active || currentVersion !== listVersion) return;

      rows.replaceChildren(...data.bookings.map(bookingRow));
      find('[data-table]').hidden = data.bookings.length === 0;
      listMessage.textContent = data.bookings.length === 0
        ? (isAdmin ? 'No bookings match this filter.' : 'You have no bookings yet.')
        : '';
      previous.disabled = offset === 0;
      next.disabled = !data.pagination.hasMore;
      find('[data-page]').textContent = `Page ${offset / PAGE_SIZE + 1}`;
    } catch (error) {
      if (!active || currentVersion !== listVersion) return;
      listMessage.textContent = '';
      handleError(error);
    }
  }

  find('[data-search]').addEventListener('submit', (event) => {
    event.preventDefault();
    clearMessages();
    searchSlots();
  });

  find('[data-booking-status]').addEventListener('change', () => {
    offset = 0;
    loadBookings();
  });

  find('[data-refresh]').addEventListener('click', () => {
    clearMessages();
    loadBookings();
  });

  previous.addEventListener('click', () => {
    offset = Math.max(0, offset - PAGE_SIZE);
    loadBookings();
  });

  next.addEventListener('click', () => {
    offset += PAGE_SIZE;
    loadBookings();
  });

  let cleanupAdmin = null;
  let cleanupClosures = null;

  if (isAdmin) {
    const adminArea = document.createElement('div');
    find('[data-book]').after(adminArea);
    cleanupAdmin = mountBookingsAdmin({
      container: adminArea,
      call,
      handleError,
      showNotice,
      clearMessages,
      isActive: () => active
    });

    const closuresArea = document.createElement('div');
    adminArea.after(closuresArea);
    cleanupClosures = mountClosuresAdmin({
      container: closuresArea,
      call,
      handleError,
      showNotice,
      clearMessages,
      isActive: () => active,
      onBookingsChanged: () => loadBookings()
    });
  }

  if (!isAdmin) {
    const today = cairoToday();
    dateInput.min = today;
    dateInput.max = addDays(today, ADVANCE_DAYS);
    dateInput.value = today;
    find('[data-book]').hidden = false;
    loadFacilities();
  }

  loadBookings();

  return () => {
    active = false;
    cleanupAdmin?.();
    cleanupClosures?.();
    listVersion++;
    slotVersion++;
    section.remove();
  };
}

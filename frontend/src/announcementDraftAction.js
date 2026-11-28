// "Create announcement draft" for an ADMIN viewing a maintenance request.
// Maintenance forwards the request to community, which creates a DRAFT that
// an admin reviews and publishes on the Announcements page.
//
// An attempt that could not be confirmed is kept in memory only (never the
// session token), so Retry resends the same Idempotency-Key and payload and
// cannot create a second draft.
const pendingAttempts = new Map();
const RETRYABLE = new Set(['COMMUNITY_UNAVAILABLE', 'OPERATION_IN_PROGRESS']);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function field(labelText, control) {
  const wrapper = element('label', undefined, 'field');
  wrapper.append(element('span', labelText), control);
  return wrapper;
}

export function mountAnnouncementDraft({ container, request, user, apiRequest, onUnauthorized }) {
  if (user.role !== 'ADMIN') {
    return () => {};
  }

  const attemptId = `${user.id}:${request.id}`;
  let active = true;
  let sending = false;

  const section = element('section', undefined, 'request-actions');
  section.append(element('h3', 'Announcement'));

  const form = element('form', undefined, 'request-action-card');
  form.noValidate = true;
  form.append(
    element('h4', 'Create announcement draft'),
    element('p', 'Community saves this as a draft. It is not published until an admin approves it on the Announcements page. The request status does not change.', 'muted')
  );

  const title = document.createElement('input');
  title.name = 'title';
  title.maxLength = 150;
  title.value = `Maintenance: ${request.title}`.slice(0, 150);

  const body = document.createElement('textarea');
  body.name = 'body';
  body.rows = 4;
  body.maxLength = 10000;

  const audience = document.createElement('select');
  audience.name = 'audienceType';
  for (const [value, label] of [['ALL', 'All residents'], ['BUILDING', 'One building']]) {
    const option = element('option', label);
    option.value = value;
    audience.append(option);
  }

  const building = document.createElement('select');
  building.name = 'buildingId';
  const buildingField = field('Building', building);
  buildingField.hidden = true;

  const status = element('p', '', 'submission-notice');
  status.setAttribute('role', 'status');
  status.hidden = true;

  const errorBox = element('p', '', 'error-message');
  errorBox.setAttribute('role', 'alert');
  errorBox.hidden = true;

  const submit = element('button', 'Create draft', 'button primary');
  submit.type = 'submit';

  const retry = element('button', 'Retry', 'button primary');
  retry.type = 'button';
  retry.hidden = true;

  const discard = element('button', 'Discard', 'button secondary');
  discard.type = 'button';
  discard.hidden = true;

  form.append(
    field('Title', title),
    field('Message', body),
    field('Audience', audience),
    buildingField,
    status,
    errorBox,
    submit,
    retry,
    discard
  );
  section.append(form);
  container.append(section);

  let buildingsLoaded = false;

  async function loadBuildings() {
    if (buildingsLoaded) return;
    building.replaceChildren(element('option', 'Loading buildings…'));
    building.disabled = true;

    try {
      const data = await apiRequest('/admin/buildings?limit=100');
      if (!active) return;

      building.replaceChildren();
      const placeholder = element('option', 'Choose a building');
      placeholder.value = '';
      building.append(placeholder);

      for (const item of data.buildings) {
        const option = element('option', `${item.code} · ${item.name}`);
        option.value = item.id;
        building.append(option);
      }

      buildingsLoaded = true;
    } catch (error) {
      if (!active) return;
      if (error.status === 401) return onUnauthorized();
      building.replaceChildren(element('option', 'Buildings could not be loaded'));
    } finally {
      if (active) {
        const pending = pendingAttempts.get(attemptId);
        if (pending?.payload.buildingId) building.value = pending.payload.buildingId;
        building.disabled = Boolean(pending);
      }
    }
  }

  audience.addEventListener('change', () => {
    buildingField.hidden = audience.value !== 'BUILDING';
    if (!buildingField.hidden) loadBuildings();
  });

  function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = !message;
  }

  function render() {
    const pending = pendingAttempts.get(attemptId);
    const locked = Boolean(pending) || sending;

    for (const control of [title, body, audience, building]) {
      control.disabled = locked;
    }

    submit.hidden = Boolean(pending);
    submit.disabled = sending;
    retry.hidden = !pending;
    discard.hidden = !pending;
    retry.disabled = sending;
    discard.disabled = sending;

    if (pending) {
      title.value = pending.payload.title;
      body.value = pending.payload.body;
      audience.value = pending.payload.audienceType;
      buildingField.hidden = pending.payload.audienceType !== 'BUILDING';
      if (!buildingField.hidden) loadBuildings();
      if (pending.payload.buildingId) building.value = pending.payload.buildingId;
      status.textContent = 'Pending: community did not confirm the draft. Retry sends the same request and will not create a duplicate.';
      status.hidden = false;
    }
  }

  async function send(attempt) {
    sending = true;
    showError('');
    render();
    const label = submit.textContent;
    submit.textContent = 'Sending…';

    try {
      const data = await apiRequest(
        `/maintenance-requests/${encodeURIComponent(request.id)}/announcement-drafts`,
        { method: 'POST', body: attempt.payload, headers: { 'Idempotency-Key': attempt.key } }
      );

      pendingAttempts.delete(attemptId);
      if (!active) return;

      form.reset();
      title.value = `Maintenance: ${request.title}`.slice(0, 150);
      buildingField.hidden = true;
      status.textContent = data.replayed
        ? 'The draft already existed and was not created again. Review it on the Announcements page.'
        : 'Draft created. Review and publish it on the Announcements page.';
      status.hidden = false;
    } catch (error) {
      if (error.status === 401) {
        if (active) onUnauthorized();
        return;
      }

      if (RETRYABLE.has(error.code)) {
        pendingAttempts.set(attemptId, attempt);
      } else {
        pendingAttempts.delete(attemptId);
        status.hidden = true;
      }

      if (active) showError(error.message);
    } finally {
      sending = false;
      if (active) {
        submit.textContent = label;
        render();
      }
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (sending || pendingAttempts.has(attemptId)) return;

    const payload = {
      title: title.value.trim(),
      body: body.value.trim(),
      audienceType: audience.value,
      buildingId: audience.value === 'BUILDING' ? building.value || null : null
    };

    if (Array.from(payload.title).length < 3) return showError('Title must contain at least 3 characters.');
    if (Array.from(payload.body).length < 10) return showError('Message must contain at least 10 characters.');
    if (payload.audienceType === 'BUILDING' && !payload.buildingId) return showError('Choose a building.');

    status.hidden = true;
    send({ key: crypto.randomUUID(), payload });
  });

  retry.addEventListener('click', () => {
    const pending = pendingAttempts.get(attemptId);
    if (pending && !sending) send(pending);
  });

  discard.addEventListener('click', () => {
    pendingAttempts.delete(attemptId);
    status.hidden = true;
    showError('');
    render();
  });

  render();

  return () => {
    active = false;
    section.remove();
  };
}

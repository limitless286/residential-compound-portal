import { getFacilityAvailability } from '../services/availabilityService.js';

export async function getAvailabilityRecord(req, res) {
  const data = await getFacilityAvailability(req.auth.user, req.params.id, req.query);
  res.status(200).json({ data, requestId: req.requestId });
}

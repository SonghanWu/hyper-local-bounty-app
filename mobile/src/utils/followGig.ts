import geofencingService from '../services/geofencing.service';

interface Gig {
  id: string;
  title: string;
  status: string;
  latitude: number | string;
  longitude: number | string;
  doneAt?: string | null;
  disputedAt?: string | null;
  cancelRequestedAt?: string | null;
  cancelDeclinedAt?: string | null;
  chargebackAt?: string | null;
  requester?: { id: string };
  helper?: { id: string };
}

/** Warn about walking away from a gig only while this person still has to be there. */
export function followGig(gig: Gig, userId: string, askedAt: number) {
  const isRequester = gig.requester?.id === userId;
  const isHelper = gig.helper?.id === userId;
  // Before someone accepts there is nobody to meet
  // or while it waits for an answer, PinGig or the bank: the work is on hold
  const isOnHold = gig.disputedAt || gig.cancelRequestedAt || gig.cancelDeclinedAt || gig.chargebackAt;
  const isOpen = gig.status === 'ACCEPTED' && (isRequester || isHelper) && !gig.doneAt && !isOnHold;
  if (!isOpen) return geofencingService.stopMonitoring(gig.id, askedAt);
  geofencingService.startMonitoring(
    gig.id,
    { latitude: Number(gig.latitude), longitude: Number(gig.longitude) },
    gig.title,
    500,
    askedAt,
  );
}

/**
 * `askedAt`: geofencingService.now() when this list of all their gigs was asked
 * for. `followed`: the gigs followed then.
 */
export function followMyGigs(gigs: Gig[], userId: string, followed: string[], askedAt: number) {
  gigs.forEach((gig) => followGig(gig, userId, askedAt));
  // Some may have gone to someone else while the phone was offline
  for (const id of followed) {
    if (!gigs.some((gig) => gig.id === id)) geofencingService.stopMonitoring(id, askedAt);
  }
}

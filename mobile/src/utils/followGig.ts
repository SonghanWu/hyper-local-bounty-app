import geofencingService from '../services/geofencing.service';

interface Gig {
  id: string;
  title: string;
  status: string;
  latitude: number | string;
  longitude: number | string;
  doneAt?: string | null;
  requester?: { id: string };
  helper?: { id: string };
}

/** Warn about walking away from a gig only while this person still has to be there. */
export function followGig(gig: Gig, userId: string) {
  const isRequester = gig.requester?.id === userId;
  const isHelper = gig.helper?.id === userId;
  // Before someone accepts there is nobody to meet
  const isOpen = gig.status === 'ACCEPTED' && (isRequester || isHelper) && !gig.doneAt;
  if (!isOpen) return geofencingService.stopMonitoring(gig.id);
  geofencingService.startMonitoring(
    gig.id,
    { latitude: Number(gig.latitude), longitude: Number(gig.longitude) },
    gig.title,
    500,
  );
}

/** `followed`: the gigs followed when this list of all their gigs was asked for. */
export function followMyGigs(gigs: Gig[], userId: string, followed: string[]) {
  gigs.forEach((gig) => followGig(gig, userId));
  // Some may have gone to someone else while the phone was offline
  for (const id of followed) {
    if (!gigs.some((gig) => gig.id === id)) geofencingService.stopMonitoring(id);
  }
}

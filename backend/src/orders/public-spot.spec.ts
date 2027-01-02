import { MAX_SHIFT_METERS, publicSpot } from './public-spot';

const rad = (d: number) => (d * Math.PI) / 180;
function metres(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  const h =
    Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Evenly over the places people live in, and the same ones every time. */
const places = Array.from({ length: 4000 }, (_, i) => ({
  latitude: -60 + ((i * 0.618034) % 1) * 130,
  longitude: -180 + ((i * 0.754878) % 1) * 360,
}));

describe('Where a gig is shown to people who have not taken it', () => {
  it('is never more than 160 metres off, and hides where in some 220 by 220 metres it is', () => {
    const off = places.map((place) => metres(place, publicSpot(place)));
    expect(Math.max(...off)).toBeLessThan(161);
    // Evenly spread in a square this big, they are 84 metres off on average
    const average = off.reduce((a, b) => a + b) / off.length;
    expect(average).toBeGreaterThan(78);
    expect(average).toBeLessThan(91);
  });

  it('is the same for everything in one cell, so a home with many gigs is not given away', () => {
    const spots = new Set<string>();
    const middle = publicSpot({ latitude: 40.8075, longitude: -73.9626 });
    for (let i = -9; i <= 9; i++)
      for (let j = -9; j <= 9; j++)
        spots.add(JSON.stringify(publicSpot({ latitude: middle.latitude + i * 0.0001, longitude: middle.longitude + j * 0.00013 })));
    expect([...spots]).toEqual([JSON.stringify(middle)]);
  });

  it('is its own spot, also as the text the database gives', () => {
    for (const place of places.slice(0, 500)) {
      const spot = publicSpot(place);
      expect(publicSpot(spot)).toEqual(spot);
      expect(publicSpot({ latitude: String(place.latitude), longitude: String(place.longitude) })).toEqual(spot);
    }
  });

  it('stays on the map at its edges, and within what the search allows for', () => {
    for (const latitude of [90, 89.9999, 89.5, 85, 0, -0.00001, -85, -89.9999, -90])
      for (const longitude of [180, 179.9999, 0, -0.00001, -179.9999, -180]) {
        const spot = publicSpot({ latitude, longitude });
        expect(Math.abs(spot.latitude)).toBeLessThanOrEqual(90);
        expect(Math.abs(spot.longitude)).toBeLessThanOrEqual(180);
        expect(metres({ latitude, longitude }, spot)).toBeLessThan(MAX_SHIFT_METERS);
      }
  });
});

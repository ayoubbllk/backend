import { Injectable, Logger } from '@nestjs/common';

export interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

export interface Drive {
  readonly traffic: boolean;
  readonly meters: number;
  readonly seconds: number;
  readonly trafficDelaySeconds: number | null;
  readonly points: LatLng[];
}

/** Même trajet demandé moins d'une minute après : on garde la réponse (quota gratuit TomTom). */
const CACHE_MS = 60_000;

/**
 * Trajet par la route et temps d'arrivée. Avec `TOMTOM_API_KEY` : circulation en
 * direct (offre gratuite TomTom) ; sans clé ou si TomTom ne répond pas : OSRM,
 * gratuit, sans circulation.
 */
@Injectable()
export class RoadEta {
  private readonly log = new Logger(RoadEta.name);
  private readonly cache = new Map<string, { at: number; drive: Drive | null }>();

  async drive(from: LatLng, to: LatLng): Promise<Drive | null> {
    // ~100 m près : le même trajet tant que le camion n'a pas bougé.
    const key = `${from.lat.toFixed(3)},${from.lng.toFixed(3)}|${to.lat.toFixed(5)},${to.lng.toFixed(5)}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.drive;
    const drive = (await this.tomtom(from, to)) ?? (await this.osrm(from, to));
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(key, { at: Date.now(), drive });
    return drive;
  }

  private async tomtom(from: LatLng, to: LatLng): Promise<Drive | null> {
    const apiKey = process.env.TOMTOM_API_KEY;
    if (!apiKey) return null;
    const url =
      `https://api.tomtom.com/routing/1/calculateRoute/${from.lat},${from.lng}:${to.lat},${to.lng}/json` +
      `?traffic=true&travelMode=car&routeType=fastest&key=${encodeURIComponent(apiKey)}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        this.log.warn(`TomTom ${res.status}`);
        return null;
      }
      const body = (await res.json()) as {
        routes?: { summary: { lengthInMeters: number; travelTimeInSeconds: number; trafficDelayInSeconds?: number }; legs: { points: { latitude: number; longitude: number }[] }[] }[];
      };
      const route = body.routes?.[0];
      if (!route) return null;
      return {
        traffic: true,
        meters: route.summary.lengthInMeters,
        seconds: Math.round(route.summary.travelTimeInSeconds),
        trafficDelaySeconds: Math.round(route.summary.trafficDelayInSeconds ?? 0),
        points: route.legs.flatMap((l) => l.points.map((p) => ({ lat: p.latitude, lng: p.longitude }))),
      };
    } catch (e) {
      this.log.warn(`TomTom injoignable : ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  private async osrm(from: LatLng, to: LatLng): Promise<Drive | null> {
    const url = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const body = (await res.json()) as { routes?: { distance: number; duration: number; geometry: { coordinates: [number, number][] } }[] };
      const route = body.routes?.[0];
      if (!route) return null;
      return {
        traffic: false,
        meters: route.distance,
        seconds: Math.round(route.duration),
        trafficDelaySeconds: null,
        points: route.geometry.coordinates.map(([lng, lat]) => ({ lat, lng })),
      };
    } catch (e) {
      this.log.warn(`OSRM injoignable : ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
}

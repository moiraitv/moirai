import { Body, Equator, Horizon, Observer, SearchRiseSet } from 'astronomy-engine';
import { Temporal } from '@js-temporal/polyfill';
import type { WeatherSolarDay } from '@moirai/shared';
import type { WeatherLocation } from './weatherkit.js';

/** Bound the location-date cache shared by live graphics and source diagnostics. */
const solarCache = { entries: 256, days: new Map<string, WeatherSolarDay>() };
/** Geometric solar-center altitude at standard sunrise or sunset, in degrees. */
const horizonAltitude = -0.833;

/** Search the location's calendar day, including days shortened or lengthened by a clock change. */
export function solarTimes(date: string, zone: string, observer: Observer): Pick<WeatherSolarDay, 'sunrise' | 'sunset'> {
	const calendarDate = Temporal.PlainDate.from(date);
	const start = new Date(calendarDate.toZonedDateTime(zone).epochMilliseconds);
	const end = calendarDate.add({ days: 1 }).toZonedDateTime(zone).epochMilliseconds;
	const days = (end - start.valueOf()) / 86_400_000;
	const event = (direction: 1 | -1) => {
		const instant = SearchRiseSet(Body.Sun, observer, direction, start, days)?.date.valueOf();
		return instant !== undefined && instant < end ? instant : undefined;
	};
	return { sunrise: event(1), sunset: event(-1) };
}

/** Cache solar events and the starting light state so playback can project any frame in the day. */
export function solarDay(date: string, zone: string, location: WeatherLocation): WeatherSolarDay {
	const key = JSON.stringify([date, zone, location.latitude, location.longitude]);
	const cached = solarCache.days.get(key);
	if (cached) {
		return cached;
	}

	const observer = new Observer(location.latitude, location.longitude, 0);
	const { sunrise, sunset } = solarTimes(date, zone, observer);
	let daylightAtStart = sunset !== undefined && (sunrise === undefined || sunset < sunrise);
	if (sunrise === undefined && sunset === undefined) {
		const start = new Date(Temporal.PlainDate.from(date).toZonedDateTime(zone).epochMilliseconds);
		const { ra, dec } = Equator(Body.Sun, start, observer, true, true);
		daylightAtStart = Horizon(start, observer, ra, dec).altitude >= horizonAltitude;
	}

	const result = { sunrise, sunset, daylightAtStart };
	if (solarCache.days.size >= solarCache.entries) {
		solarCache.days.delete(solarCache.days.keys().next().value!);
	}
	solarCache.days.set(key, result);
	return result;
}

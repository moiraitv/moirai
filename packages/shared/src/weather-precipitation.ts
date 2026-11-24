import type { WeatherPresentation, WeatherReadings, WeatherView } from './weather.js';

/** A visible depth or rate with its optional provider-reported precipitation kind. */
interface PrecipitationAmount {
	value: string;
	unit: string;
	kind?: 'rain' | 'snow';
}

/** Keep on-air amounts compact without grouping digits or padding whole values. */
const precipitationNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, useGrouping: false });

/** Convert canonical millimeters and distinguish a trace from a reported zero. */
function precipitationDepth(value: number, units: WeatherPresentation['units'], rate: boolean, kind?: PrecipitationAmount['kind']): PrecipitationAmount {
	const imperial = units === 'imperial';
	const centimeters = !imperial && (!rate || value >= 10);
	const converted = value / (imperial ? 25.4 : centimeters ? 10 : 1);
	return {
		value: value > 0 && converted < 0.1 ? '<0.1' : precipitationNumber.format(converted),
		unit: (imperial ? '"' : centimeters ? ' cm' : ' mm') + (rate ? '/h' : ''),
		...(kind && { kind }),
	};
}

/** Prefer forecast totals per precipitation kind and keep current rates on a common basis. */
export function weatherPrecipitation(reading: WeatherReadings, units: WeatherPresentation['units'], mode: WeatherView['mode']) {
	const chance = reading.chance === undefined ? undefined : (reading.chance * 100).toFixed(0) + '%';
	const hasAmounts = reading.rainAmount !== undefined || reading.snowAmount !== undefined;
	const preferCurrentRates = (reading.rainRate ?? 0) > 0 || (reading.snowRate ?? 0) > 0
		|| !hasAmounts && (reading.rainRate !== undefined || reading.snowRate !== undefined);
	const rainIsRate = mode === 'forecast' ? reading.rainAmount === undefined : preferCurrentRates;
	const snowIsRate = mode === 'forecast' ? reading.snowAmount === undefined : preferCurrentRates;
	const rain = rainIsRate ? reading.rainRate : reading.rainAmount;
	const snow = snowIsRate ? reading.snowRate : reading.snowAmount;
	const genericRate = reading.rate !== undefined && (mode === 'current' || reading.amount === undefined);
	const generic = genericRate ? reading.rate : reading.amount;

	const amounts: PrecipitationAmount[] = [];
	if (rain !== undefined && rain > 0) {
		amounts.push(precipitationDepth(rain, units, rainIsRate, 'rain'));
	}
	if (snow !== undefined && snow > 0) {
		amounts.push(precipitationDepth(snow, units, snowIsRate, 'snow'));
	}
	if (!amounts.length) {
		if (generic !== undefined && (generic > 0 || rain === undefined && snow === undefined)) {
			amounts.push(precipitationDepth(generic, units, genericRate));
		}
		else if (rain === 0 || snow === 0) {
			const kind = snow === 0 && (rain !== 0 || reading.condition === 'snow') ? 'snow' : 'rain';
			amounts.push(precipitationDepth(0, units, kind === 'snow' ? snowIsRate : rainIsRate, kind));
		}
	}
	return { chance, amounts };
}

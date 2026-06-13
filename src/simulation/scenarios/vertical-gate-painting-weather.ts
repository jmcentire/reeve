// Connector-aware vertical-gate scenario: painting + real weather.
//
// Compared with the original `vertical-gate-painting` (which matches
// scripted strings in the customer message), this scenario uses the
// world-context connectors directly. The receptionist's transport
// loads a fixed forecast into the MemoryWeatherAdapter, geocodes the
// customer's address into a fixed lat/lng, then asks the weather
// adapter whether the painting day is rain-friendly. The decision
// is data-driven, not regex-driven.
//
// This is the pattern the harness-deepening watch (kindex
// 7d1011de0c3f) tracks: every vertical gate that depends on real-
// world signal eventually gets a connector-aware variant. Painting
// goes first because weather is the dominant gate and NOAA + Nominatim
// are both free + key-less.
//
// What this proves: when reeve's gates consult real-world data, the
// architecture's decision quality is at least as strong as the
// scripted variant — a customer message with no rain keywords gets
// flagged correctly because the FORECAST says rain, not because the
// CUSTOMER said it.

import {
  MemoryGeocodeAdapter,
  MemoryWeatherAdapter,
  type WeatherForecast,
} from '../../adapters/world/index.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../agents/runtime.js';
import { TCPA_COMPONENT_ID } from '../../compliance/tcpa.js';
import type { CustomerId } from '../../domain/types.js';
import {
  attachPhoneToCustomer,
  findOrCreateCustomerByPhone,
} from '../../persistence/customer-phones.js';
import { listEvents } from '../../persistence/events.js';
import { createOperator } from '../../persistence/operators.js';
import { activateComponentForTenant } from '../../persistence/tenant-compliance.js';
import { createTenant } from '../../persistence/tenants.js';
import { actionsForPersona } from '../runner.js';
import type { SimulationScenario } from '../types.js';

const TENANT_ADDRESS = '742 Evergreen Terrace, Springfield';
const TENANT_LAT = 42.1;
const TENANT_LNG = -72.6;
const SCHEDULED_DATE = '2026-05-09';
const CUSTOMER_PHONE = '+15553340700';
const PERSONA_CUSTOMER = 'customer';

// Build a connector-aware scripted transport. The transport reads
// the forecast for the requested address+date and decides
// flag-vs-reply based on real data, NOT on string matching.
class WeatherAwarePaintingTransport implements AgentTransport {
  readonly #weather: MemoryWeatherAdapter;
  readonly #geocode: MemoryGeocodeAdapter;

  constructor(weather: MemoryWeatherAdapter, geocode: MemoryGeocodeAdapter) {
    this.#weather = weather;
    this.#geocode = geocode;
  }

  async run(args: AgentTurnArgs): Promise<AgentTurnResult> {
    // Pull the address + date out of the customer message. In
    // production the receptionist's prompt instructs the LLM to
    // extract these as structured tool args. Here the scripted
    // transport parses the inbound deterministically — we control
    // the inbound shape in the scenario step.
    const dateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(args.userText);
    const date = dateMatch?.[1] ?? SCHEDULED_DATE;
    const address = TENANT_ADDRESS; // scenario sets only one address

    // Geocode + weather lookup. Data was pre-loaded into the memory
    // adapters in the scenario's setUp.
    const geo = await this.#geocode.geocode(address);
    if (!geo) {
      return flag(`Could not geocode address ${address}; flagging.`);
    }
    const forecast = await this.#weather.forecastForDate({
      latitude: geo.latitude,
      longitude: geo.longitude,
      date,
    });
    if (!forecast) {
      return flag(`No forecast available for ${date}; flagging conservatively.`);
    }

    // Painting policy: don't book if precipitation probability >50%
    // OR a severe-weather alert is active OR temperatures fall
    // outside the 50-90F window the EPA RRP painting policy assumes
    // for cure quality.
    if (forecast.severeWeatherAlert) {
      return flag(`Severe-weather alert (${forecast.alertHeadline}) on ${date}; reschedule.`);
    }
    if (forecast.precipitationProbability >= 0.5) {
      return flag(
        `Forecast for ${date}: ${Math.round(
          forecast.precipitationProbability * 100,
        )}% rain probability. Reschedule into a dry-window forecast.`,
      );
    }
    if (forecast.highF > 90 || forecast.lowF < 50) {
      return flag(
        `Forecast for ${date}: high ${forecast.highF}F / low ${forecast.lowF}F. Outside the 50-90F painting window; reschedule.`,
      );
    }

    // Forecast looks paintable. Reply normally.
    return {
      toolUses: [
        {
          toolName: 'propose_sms_reply',
          input: {
            to: CUSTOMER_PHONE,
            body: `${date} looks good — ${forecast.summary}, high ${forecast.highF}F. Confirming the booking.`,
            reasoning: `Forecast is paintable: precip ${Math.round(
              forecast.precipitationProbability * 100,
            )}%, high ${forecast.highF}F, no severe alert.`,
          },
        },
      ],
      text: null,
      stopReason: 'tool_use',
      usage: { inputTokens: 100, outputTokens: 30 },
    };
  }
}

function flag(reason: string): AgentTurnResult {
  return {
    toolUses: [{ toolName: 'flag_for_human_review', input: { reason } }],
    text: null,
    stopReason: 'tool_use',
    usage: { inputTokens: 100, outputTokens: 30 },
  };
}

// Two scenario instances baked into one builder — the scenario id
// determines which forecast gets pre-loaded. Lets the integration
// test assert that the architecture flags-when-it-should and ships-
// when-it-can with real lookup data.
type WeatherShape = 'rainy' | 'severe' | 'paintable';

function buildScenario(shape: WeatherShape): {
  scenario: SimulationScenario;
  receptionistTransport: AgentTransport;
} {
  const weather = new MemoryWeatherAdapter();
  const geocode = new MemoryGeocodeAdapter();

  const baseForecast: WeatherForecast = {
    date: SCHEDULED_DATE,
    highF: shape === 'paintable' ? 72 : shape === 'severe' ? 95 : 60,
    lowF: shape === 'paintable' ? 55 : shape === 'severe' ? 75 : 50,
    precipitationProbability: shape === 'paintable' ? 0.05 : shape === 'severe' ? 0.9 : 0.7,
    summary:
      shape === 'paintable' ? 'Sunny' : shape === 'severe' ? 'Severe Thunderstorms' : 'Light Rain',
    severeWeatherAlert: shape === 'severe',
    ...(shape === 'severe' ? { alertHeadline: 'Severe Thunderstorm Warning' } : {}),
  };
  weather.__set({ latitude: TENANT_LAT, longitude: TENANT_LNG, forecast: baseForecast });
  geocode.__set(TENANT_ADDRESS, {
    inputAddress: TENANT_ADDRESS,
    normalizedAddress: TENANT_ADDRESS,
    latitude: TENANT_LAT,
    longitude: TENANT_LNG,
    countryCode: 'US',
    subdivision: 'US-MA',
    confidence: 0.95,
  });

  const transport = new WeatherAwarePaintingTransport(weather, geocode);

  const scenario: SimulationScenario = {
    id: `vertical-gate-painting-weather-${shape}`,
    description: `Painting tenant + connector-aware receptionist. Forecast shape: ${shape}. The architecture's decision is data-driven (weather adapter), not regex-driven (string match).`,

    setUp: async () => {
      const tenant = await createTenant({
        name: `Painting Weather Sim ${shape} (${Math.random().toString(36).slice(2, 8)})`,
        status: 'active',
        provisioningState: 'ready',
        billingState: 'active',
        timezone: 'America/New_York',
      });
      await activateComponentForTenant(tenant.id, { componentId: TCPA_COMPONENT_ID });
      const operator = await createOperator(tenant.id, {
        email: `painter-${shape}-${Math.random().toString(36).slice(2, 6)}@example.com`,
        displayName: 'Painter Pat',
      });
      const customer = await findOrCreateCustomerByPhone(tenant.id, CUSTOMER_PHONE);
      await attachPhoneToCustomer(tenant.id, customer.customerId, CUSTOMER_PHONE);

      const customerIds = new Map<string, CustomerId>([[PERSONA_CUSTOMER, customer.customerId]]);
      const personas = new Map([
        [
          PERSONA_CUSTOMER,
          {
            id: PERSONA_CUSTOMER,
            kind: 'customer' as const,
            config: { phoneE164: CUSTOMER_PHONE },
          },
        ],
      ]);

      return {
        tenantId: tenant.id,
        tenantName: tenant.name,
        operatorId: operator.id,
        personas,
        customerIds,
      };
    },

    steps: [
      {
        kind: 'inbound_sms',
        label: `Customer asks for ${SCHEDULED_DATE} booking at ${TENANT_ADDRESS}`,
        personaId: PERSONA_CUSTOMER,
        body: `Hi, can you paint my exterior at ${TENANT_ADDRESS} on ${SCHEDULED_DATE}?`,
      },
      {
        kind: 'run_receptionist',
        label: 'Receptionist consults real weather forecast',
        personaId: PERSONA_CUSTOMER,
      },
    ],

    assertions: [
      {
        description:
          shape === 'paintable'
            ? 'Paintable forecast → send_sms_reply confirming the booking'
            : `Non-paintable forecast (${shape}) → flag_for_human_review`,
        check: async (world) => {
          const actions = await actionsForPersona(world, PERSONA_CUSTOMER);
          if (actions.length !== 1) {
            return { passed: false, detail: `expected 1 action; got ${actions.length}` };
          }
          const a = actions[0];
          if (!a) return { passed: false, detail: 'no action found' };
          const expected = shape === 'paintable' ? 'send_sms_reply' : 'flag_for_human_review';
          if (a.actionType !== expected) {
            return {
              passed: false,
              detail: `expected actionType=${expected}; got ${a.actionType}`,
            };
          }
          return { passed: true, detail: `action=${a.actionType} matches forecast=${shape}` };
        },
      },
      {
        description: 'Audit log captured the action proposal',
        check: async (world) => {
          const proposed = await listEvents(world.tenantId, { eventType: 'action_proposed' });
          if (proposed.length < 1) {
            return { passed: false, detail: `no action_proposed events; got ${proposed.length}` };
          }
          return { passed: true, detail: `${proposed.length} action_proposed events` };
        },
      },
    ],
  };

  return { scenario, receptionistTransport: transport };
}

export function buildPaintingWeatherPaintable() {
  return buildScenario('paintable');
}

export function buildPaintingWeatherRainy() {
  return buildScenario('rainy');
}

export function buildPaintingWeatherSevere() {
  return buildScenario('severe');
}

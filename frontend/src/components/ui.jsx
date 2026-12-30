import React, { useEffect, useState } from 'react';
import { t } from '../i18n';
import { isUnconfirmed } from '../utils/geo';

export const Icon = ({ name, className = '' }) => (
  <span aria-hidden="true" className={`material-symbols-outlined ${className}`}>{name}</span>
);

// Re-renders only the component that uses it, only when the service changes
export function useService(service) {
  const [state, setState] = useState(service.state);
  useEffect(() => service.subscribe(setState), [service]);
  return state;
}

export const TYPES = ['pothole', 'speed-breaker', 'metal-plate'];
export const typeName = type => t(`type.${TYPES.includes(type) ? type : 'hazard'}`);
// "Pothole", or "Possible pothole" while only a motion sensor has noticed it
export const hazardName = pin => (isUnconfirmed(pin) ? t('type.maybe', { type: typeName(pin.type).toLowerCase() }) : typeName(pin.type));
export const TYPE_ICON = { pothole: 'warning', 'speed-breaker': 'speed', 'metal-plate': 'shield' };
export const SEVERITY_COLORS = { Minor: '#2E9E5B', Moderate: '#E08A00', Severe: '#DB3A2F', Critical: '#8F1414' };
// How serious a hazard is: colour only here and on the map, always next to a text or label
export const SeverityDot = ({ severity }) => <span aria-hidden="true" className="w-3 h-3 rounded-full shrink-0 ring-1 ring-inset ring-white/25" style={{ background: SEVERITY_COLORS[severity] || SEVERITY_COLORS.Severe }} />;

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
export const SEVERITY_COLORS = { Minor: '#10b981', Moderate: '#f59e0b', Severe: '#ef4444', Critical: '#7f1d1d' };

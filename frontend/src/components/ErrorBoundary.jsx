import React from 'react';
import { reportError } from '../utils/errorReporter';
import { t } from '../i18n';

/**
 * RoadBump Bulletproof Error Boundary
 * Prevents any unhandled exception or render glitch from blanking out the screen.
 * Provides instant 1-tap self-healing recovery.
 */
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null
    };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error('🚨 [RoadBump ErrorBoundary caught exception]:', error, errorInfo);
    this.setState({ errorInfo });
    reportError(error, { kind: 'boundary', component: errorInfo && errorInfo.componentStack });
  }

  handleRecover = () => {
    this.setState({ hasError: false, error: null, errorInfo: null });
    // Reset path or dispatch reset event if needed
    try {
      window.dispatchEvent(new CustomEvent('roadbump:recover'));
    } catch (_) {}
  };

  handleReload = () => {
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      const errorMsg = this.state.error?.message || '';

      return (
        <div className="min-h-screen w-full px-5 flex items-center justify-center">
          <div role="alert" className="card w-full max-w-sm p-5 flex flex-col gap-4">
            <div>
              <h1 className="text-2xl font-semibold">{t('err.title')}</h1>
              <p className="mt-2 text-sm text-ink2">{t('err.body')}</p>
            </div>
            <p className="text-xs text-muted break-words">{errorMsg}</p>
            <button type="button" onClick={this.handleRecover} className="btn btn-primary">{t('err.again')}</button>
            <button type="button" onClick={this.handleReload} className="btn btn-quiet">{t('err.restart')}</button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

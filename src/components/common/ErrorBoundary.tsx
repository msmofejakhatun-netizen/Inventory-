import React from 'react';
import { AlertTriangle, RotateCcw, X } from 'lucide-react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  resetKey?: string | number | null;
  fallbackTitle?: string;
  fallbackDescription?: string;
  onDismiss?: () => void;
  variant?: 'inline' | 'modal';
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  declare props: Readonly<ErrorBoundaryProps>;
  declare state: ErrorBoundaryState;
  declare setState: (
    state: Partial<ErrorBoundaryState> | ((prevState: Readonly<ErrorBoundaryState>) => Partial<ErrorBoundaryState> | null),
    callback?: () => void
  ) => void;

  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
    };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage:
        error && typeof error.message === 'string' && error.message.trim()
          ? error.message.trim()
          : 'An unexpected rendering error occurred.',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('STOQO UI ErrorBoundary caught error:', error, info?.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  private handleRetry = () => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const title = this.props.fallbackTitle || 'Something went wrong';
    const description =
      this.props.fallbackDescription ||
      'Unable to display this section due to an unexpected error. Please retry or close and try again.';

    const card = (
      <div
        role="alert"
        className="w-full max-w-md rounded-2xl border border-rose-200 bg-white shadow-xl overflow-hidden"
      >
        <div className="px-5 py-4 bg-rose-50 border-b border-rose-200 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-rose-950">{title}</h3>
              <p className="text-xs text-rose-800 mt-0.5">{description}</p>
            </div>
          </div>
          {this.props.onDismiss && (
            <button
              type="button"
              onClick={this.props.onDismiss}
              aria-label="Close error dialog"
              className="p-1.5 rounded-lg text-rose-700 hover:bg-rose-100 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="p-5 space-y-4">
          <div className="p-3 rounded-lg bg-stone-50 border border-stone-200 text-xs font-mono text-stone-700 break-words">
            {this.state.errorMessage}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={this.handleRetry}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-stone-800 text-xs font-semibold"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Retry</span>
            </button>
            {this.props.onDismiss && (
              <button
                type="button"
                onClick={this.props.onDismiss}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-semibold"
              >
                <span>Close</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );

    if (this.props.variant === 'modal') {
      return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/65 backdrop-blur-xs p-4">
          {card}
        </div>
      );
    }

    return <div className="flex items-center justify-center p-4">{card}</div>;
  }
}

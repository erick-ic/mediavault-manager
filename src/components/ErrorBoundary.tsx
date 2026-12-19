import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || '发生未知渲染异常'
    };
  }

  componentDidCatch(error: Error): void {
    console.error('[MediaVault][ErrorBoundary]', error.name, error.message);
  }

  private handleReset = () => {
    this.setState({ hasError: false, errorMessage: '' });
    this.props.onReset?.();
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex h-full min-h-[260px] w-full items-center justify-center p-8">
          <div className="glass-panel max-w-md rounded-2xl p-6 text-center">
            <h2 className="text-[15px] font-semibold text-slate-900">
              {this.props.fallbackTitle ?? '界面渲染出现异常'}
            </h2>
            <p className="mt-2 break-all text-[12px] leading-relaxed text-slate-500">
              {this.state.errorMessage}
            </p>
            <p className="mt-2 text-[11px] text-slate-400">
              底层保险库与加密数据库未受影响，可尝试局部恢复视图。
            </p>
            <div className="mt-4 flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={this.handleReset}
                className="btn-accent rounded-xl px-4 py-1.5 text-[12px] font-medium"
              >
                重试恢复视图
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="rounded-xl border border-slate-300/60 bg-white/70 px-3.5 py-1.5 text-[12px] font-medium text-slate-700 hover:bg-white"
              >
                刷新窗口
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

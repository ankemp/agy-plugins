import { Component, type ErrorInfo, type ReactNode } from 'react';
import styles from './DiffWorkspace.module.css';

export interface DiffErrorBoundaryProps {
  filePath: string;
  rawPatch: string;
  children: ReactNode;
}

interface DiffErrorBoundaryState {
  error: Error | null;
}

export class DiffErrorBoundary extends Component<
  DiffErrorBoundaryProps,
  DiffErrorBoundaryState
> {
  state: DiffErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): DiffErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(
      `Diff render error for ${this.props.filePath}:`,
      error,
      info.componentStack,
    );
  }

  render() {
    if (this.state.error) {
      return (
        <div className={styles.diffErrorFallback}>
          <div className={styles.diffErrorBanner} role="alert">
            Unable to render formatted diff for{' '}
            <strong>{this.props.filePath}</strong>: {this.state.error.message}
          </div>
          <pre className={styles.rawPatchPre}>{this.props.rawPatch}</pre>
        </div>
      );
    }

    return this.props.children;
  }
}

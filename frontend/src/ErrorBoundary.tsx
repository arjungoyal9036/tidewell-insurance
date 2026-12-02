import { Component, type ErrorInfo, type ReactNode } from "react";

/** Catches render errors in a page so the user sees a message (and the rest of the app) instead of a blank screen. */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Page crashed", error, info.componentStack);
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    // Navigating to another page clears the error.
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="state error" role="alert">
        <strong>Something went wrong on this page.</strong>
        <div className="small">{this.state.error.message}</div>
        <div className="actions" style={{ marginTop: "0.6rem" }}>
          <button onClick={() => window.location.reload()}>Reload</button>
          <a className="button ghost" href="/">Go to overview</a>
        </div>
      </div>
    );
  }
}

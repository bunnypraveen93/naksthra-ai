import React from 'react';

export function LiveModeOverlay({
  isLiveActive,
  liveState,
  liveStatusText,
  tapBlink,
  liveVoice,
  isMuted,
  chimesEnabled,
  audioBlocked,
  micError,
  connectionError,
  liveOrbGlowRef,
  liveMicRingRef,
  onClose,
  onOrbTap,
  onInterrupt,
  onToggleMute,
  onToggleChimes,
  onCycleVoice,
  onResumeAudio,
  onRetryMic,
  onRetryConnection
}) {
  const modalClasses = ['live-modal'];
  if (isLiveActive) modalClasses.push('active');
  if (liveState) modalClasses.push(liveState);
  if (isMuted) modalClasses.push('muted');

  return (
    <div
      className={modalClasses.join(' ')}
      id="liveModal"
      role="dialog"
      aria-modal="true"
      aria-hidden={!isLiveActive}
      aria-label="Nakshatra AI Live Mode"
    >
      <div className="live-ambient-bg" aria-hidden="true" />
      <div className="live-header">
        <div className="top-brand">
          <img src="images/ic_launcher.png" alt="Nakshatra" />
          <span className="top-brand-text">
            Nakshatra <span className="gradient-text">AI</span>
          </span>
        </div>

        <div className="live-header-pills">
          <button
            type="button"
            className="live-chip-btn live-voice-chip"
            onClick={onCycleVoice}
            title="Switch Gemini Voice"
            aria-label="Switch Gemini Voice"
          >
            <i className="fa-solid fa-sliders" aria-hidden="true" />
            <span>{liveVoice}</span>
          </button>

          <button
            type="button"
            className="live-close-btn"
            id="liveCloseBtn"
            onClick={onClose}
            title="Close Live Mode"
            aria-label="Close Live Mode"
          >
            <i className="fa-solid fa-xmark" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="live-center-stage">
        <div className="live-orb-container">
          <div ref={liveMicRingRef} className="live-mic-ring" aria-hidden="true" />
          <div ref={liveOrbGlowRef} className="live-orb-glow" aria-hidden="true" />
          <div className="live-wave" aria-hidden="true" />
          <div className="live-wave wave-secondary" aria-hidden="true" />
          <div
            className={tapBlink ? 'live-orb-core tap-blink' : 'live-orb-core'}
            id="liveOrbCore"
            onClick={onOrbTap}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOrbTap();
              }
            }}
            title="Tap to interact or interrupt when speaking"
            role="button"
            tabIndex={isLiveActive ? 0 : -1}
            aria-label="Nakshatra Live Voice Orb"
          >
            <div className="live-orb-aurora aurora-cyan" aria-hidden="true" />
            <div className="live-orb-aurora aurora-violet" aria-hidden="true" />
            <div className="live-orb-eyes" aria-hidden="true">
              <span className="live-orb-eye" />
              <span className="live-orb-eye" />
            </div>
            <div className="live-orb-aurora aurora-highlight" aria-hidden="true" />
            <div className="live-orb-glass" aria-hidden="true" />
          </div>
        </div>

        <div className="live-status-container">
          <div className="live-state-text" id="liveStateText" role="status" aria-live="polite">
            {liveStatusText}
          </div>

          {(micError || connectionError) && (
            <div className="live-error-banner" role="alert">
              {micError || connectionError}
            </div>
          )}
        </div>
      </div>

      <div className="live-controls">
        {audioBlocked ? (
          <button type="button" className="live-recovery-pill" onClick={onResumeAudio}>
            <i className="fa-solid fa-volume-high" aria-hidden="true" />
            <span>Tap to resume audio</span>
          </button>
        ) : micError ? (
          <button type="button" className="live-recovery-pill" onClick={onRetryMic}>
            <i className="fa-solid fa-microphone" aria-hidden="true" />
            <span>Retry microphone</span>
          </button>
        ) : connectionError ? (
          <button type="button" className="live-recovery-pill" onClick={onRetryConnection}>
            <i className="fa-solid fa-rotate-right" aria-hidden="true" />
            <span>Retry connection</span>
          </button>
        ) : (
          <div className="live-bottom-bar">
            <button
              type="button"
              className={`live-control-circle ${isMuted ? 'is-muted' : ''}`}
              onClick={onToggleMute}
              title={isMuted ? 'Unmute Microphone' : 'Mute Microphone'}
              aria-label={isMuted ? 'Unmute Microphone' : 'Mute Microphone'}
            >
              <i className={isMuted ? 'fa-solid fa-microphone-slash' : 'fa-solid fa-microphone'} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="live-interrupt-pill"
              id="liveInterruptBtn"
              onClick={onInterrupt}
              title="Interrupt AI"
            >
              <i className="fa-solid fa-hand" aria-hidden="true" />
              <span>Tap to interrupt</span>
            </button>

            <button
              type="button"
              className={`live-control-circle ${!chimesEnabled ? 'is-dimmed' : ''}`}
              onClick={onToggleChimes}
              title={chimesEnabled ? 'Mute sound cues' : 'Enable sound cues'}
              aria-label={chimesEnabled ? 'Mute sound cues' : 'Enable sound cues'}
            >
              <i className={chimesEnabled ? 'fa-solid fa-bell' : 'fa-solid fa-bell-slash'} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="live-control-circle live-end-call-btn"
              onClick={onClose}
              title="End Live Call"
              aria-label="End Live Call"
            >
              <i className="fa-solid fa-phone-slash" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

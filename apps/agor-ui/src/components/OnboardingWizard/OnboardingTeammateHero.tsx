// biome-ignore-all lint/plugin/noHardcodedColorLiteral: intentional dark-glass first-run surface, matching the owning wizard (glow, glass and particle values have no semantic token)

/**
 * The teammate's avatar as the centerpiece of the first-run wizard: a soft
 * accent glow, a one-shot ring and a particle burst around their emoji.
 * Animations come from the wizard's ONB_ANIM_CSS classes; re-key the hero
 * (`burstKey`) to replay the burst when the name or look changes.
 */

const PARTICLE_COLORS = ['#2e9a92', '#60d9d4', '#a5f3ef', '#2e9a92', '#60d9d4'];
const PARTICLE_DIRS = [
  [0, -72],
  [51, -51],
  [72, 0],
  [51, 51],
  [0, 72],
  [-51, 51],
  [-72, 0],
  [-51, -51],
] as const;

const GLASS_CARD_BG =
  'linear-gradient(135deg, rgba(255,255,255,0.1) 0%, rgba(255,255,255,0.04) 100%)';
const GLASS_CARD_BORDER = '1px solid rgba(255,255,255,0.16)';
const GLASS_CARD_SHADOW = '0 4px 20px rgba(0,0,0,0.3), inset 0 1px 0 rgba(255,255,255,0.13)';

// Three dots on the orbit, placed as in the prototype.
const ORBIT_DOTS: React.CSSProperties[] = [
  { left: '50%', top: -2 },
  { left: -2, top: '60%' },
  { right: 6, bottom: 4 },
];

export function OnboardingTeammateHero({
  emoji,
  burstKey,
  size = 92,
}: {
  emoji: string;
  /** Changing this replays the pop, ring and particles. */
  burstKey?: string;
  size?: number;
}) {
  return (
    <div
      key={burstKey}
      aria-hidden="true"
      style={{ position: 'relative', width: size, height: size, margin: '0 auto 14px' }}
    >
      <div
        className="onb-glow"
        style={{
          position: 'absolute',
          inset: -34,
          borderRadius: '50%',
          background:
            'radial-gradient(circle, rgba(46,154,146,0.45) 0%, rgba(46,154,146,0.14) 42%, transparent 70%)',
          filter: 'blur(4px)',
          pointerEvents: 'none',
        }}
      />
      <div
        className="onb-orbit"
        style={{ position: 'absolute', inset: -16, borderRadius: '50%', pointerEvents: 'none' }}
      >
        {ORBIT_DOTS.map((dot) => (
          <i
            key={`${dot.left ?? dot.right}:${dot.top ?? dot.bottom}`}
            style={{
              position: 'absolute',
              width: 5,
              height: 5,
              borderRadius: '50%',
              background: '#60d9d4',
              boxShadow: '0 0 8px #60d9d4',
              ...dot,
            }}
          />
        ))}
      </div>
      <div
        className="onb-ring"
        style={{
          position: 'absolute',
          inset: 0,
          borderRadius: '50%',
          border: '2px solid rgba(46,154,146,0.6)',
          pointerEvents: 'none',
        }}
      />
      <div
        className="onb-check"
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: '50%',
          fontSize: Math.round(size / 2),
          lineHeight: 1,
          background: GLASS_CARD_BG,
          border: GLASS_CARD_BORDER,
          boxShadow: GLASS_CARD_SHADOW,
          backdropFilter: 'blur(20px)',
          WebkitBackdropFilter: 'blur(20px)',
        }}
      >
        <span>{emoji || '🤖'}</span>
      </div>
      {PARTICLE_DIRS.map(([px, py], i) => (
        <div
          key={`${px}:${py}`}
          className="onb-particle"
          style={{
            position: 'absolute',
            width: 7,
            height: 7,
            borderRadius: px === 0 || py === 0 ? '50%' : 2,
            background: PARTICLE_COLORS[i % PARTICLE_COLORS.length],
            top: '50%',
            left: '50%',
            marginTop: -3.5,
            marginLeft: -3.5,
            animation: `onb-p${i} 0.8s cubic-bezier(0.4,0,0.2,1) ${0.2 + i * 0.03}s both`,
          }}
        />
      ))}
    </div>
  );
}

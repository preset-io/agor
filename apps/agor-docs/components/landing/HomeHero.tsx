'use client';

import { Pause, Play } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { trackEvent } from '../../lib/analytics';
import { TIER_CTA_LABELS } from '../../lib/cloudCta';
import { CloudCtaLink } from '../CloudCtaLink';
import { SETUP_OFFER_TITLE } from '../HubSpotMeetingModal';
import { HighlightedText, HOME_HERO } from '../heroCopy';
import styles from '../LandingPage.module.css';
import { DemoButton } from './DemoButton';
import { HeroLogo } from './HeroLogo';
import { LandingLink } from './LandingLink';
import { LANDING_PAGES } from './pages';

/**
 * Home hero (design handoff 2a): the pitch over a full-bleed video, the CTAs
 * in two labelled tiers (Agor Cloud first, then a smaller limited-time setup
 * offer below it), and the landing pages as a quiet row along the bottom edge,
 * so visitors who never scroll still see a way in. Community Edition lives in
 * the nav (GitHub icon) and the docs.
 */
/** `?heroBlur=true` soft-focuses the hero video for this browser; `?heroBlur=false` clears it. */
const HERO_BLUR_KEY = 'agor-hero-blur';

function useHeroBlur(): boolean {
  const [blur, setBlur] = useState(false);
  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get('heroBlur');
    let on = param === 'true';
    try {
      if (param === 'true') localStorage.setItem(HERO_BLUR_KEY, '1');
      else if (param === 'false') localStorage.removeItem(HERO_BLUR_KEY);
      else on = localStorage.getItem(HERO_BLUR_KEY) === '1';
    } catch {
      // Storage blocked: only the query param counts.
    }
    setBlur(on);
  }, []);
  return blur;
}

export function HomeHero() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [paused, setPaused] = useState(false);
  const blur = useHeroBlur();
  // The tilt and its depth blur animate a registered CSS property
  // (@property --hero-tilt). Browsers without it (Safari < 16.4, Firefox <
  // 128) would snap between angles, so they get the video held still instead.
  const [still, setStill] = useState(false);
  useEffect(() => {
    if (!('registerProperty' in CSS)) setStill(true);
  }, []);

  // Reduced motion or data saver: stay on the poster frame.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
      ?.saveData;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || saveData) {
      video.pause();
      setPaused(true);
    } else {
      video.play().catch(() => setPaused(true));
    }
  }, []);

  const togglePlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      video.play().then(() => setPaused(false));
    } else {
      video.pause();
      setPaused(true);
    }
  };

  return (
    <div className={styles.homeHero} data-troupe-section="hero">
      {/* Decorative loop; the poster is the layer's background image so it shows
          while loading, when paused, and under reduced motion. */}
      <div
        className={[
          styles.homeHeroVideo,
          blur && styles.homeHeroVideoBlur,
          still && styles.homeHeroVideoStill,
        ]
          .filter(Boolean)
          .join(' ')}
        aria-hidden="true"
      >
        <video
          ref={videoRef}
          muted
          loop
          playsInline
          preload="metadata"
          poster="/videos/agor-hero-poster.jpg"
        >
          <source src="/videos/agor-hero-540.mp4" type="video/mp4" media="(max-width: 720px)" />
          <source src="/videos/agor-hero-720.mp4" type="video/mp4" media="(max-width: 1280px)" />
          <source src="/videos/agor-hero.mp4" type="video/mp4" />
        </video>
        <div className={styles.homeHeroDepth} />
      </div>
      <div className={styles.homeHeroScrim} aria-hidden="true" />

      <section className={styles.homePitch}>
        <div className={styles.homePitchContent}>
          {/* The troupe emerges from behind this (it anchors on .homeBadge). */}
          <HeroLogo className={styles.homeBadge} />
          <h1>
            {HOME_HERO.headline.split('\n').map((line, index) => (
              <span key={line} className={index > 0 ? styles.homePromise : undefined}>
                <HighlightedText text={line} />
              </span>
            ))}
          </h1>
          <p className={styles.homeSub}>
            <HighlightedText text={HOME_HERO.subheadline} />
          </p>
          <div className={styles.homeTiers}>
            <div className={styles.homeTier}>
              <p className={styles.homeKicker}>Agor Cloud</p>
              <div className={styles.homeCtaRow}>
                <CloudCtaLink
                  placement="landing-hero"
                  labels={TIER_CTA_LABELS}
                  className={styles.homePrimary}
                />
                <DemoButton className={styles.homeSecondary}>Book a demo</DemoButton>
              </div>
            </div>
            <div className={`${styles.homeTier} ${styles.homeTierOffer}`}>
              <p className={`${styles.homeKicker} ${styles.homeKickerMuted}`}>Limited-time offer</p>
              <p className={styles.homeOfferLine}>
                Let us get you up and running. Book a time and we’ll set up your first AI teammate
                with you, free.
              </p>
              <div className={styles.homeOfferRow}>
                <DemoButton className={styles.homeOfferBtn} title={SETUP_OFFER_TITLE} showIntro>
                  Book a setup call
                </DemoButton>
                <Link
                  href="/get-started-with-agor"
                  className={styles.homeOfferLink}
                  onClick={() =>
                    trackEvent('nav_click', {
                      target: '/get-started-with-agor',
                      placement: 'home-hero-offer',
                    })
                  }
                >
                  How it works
                </Link>
              </div>
            </div>
          </div>
        </div>
      </section>

      <nav className={styles.homeRow} aria-label="Explore Agor">
        {LANDING_PAGES.map((page) => (
          <LandingLink
            key={page.id}
            page={page.id}
            placement="home-hero"
            className={styles.homeRowItem}
          >
            <span className={styles.homeRowLabel}>
              {page.navLabel}
              <span aria-hidden="true">→</span>
            </span>
            <span className={styles.homeRowDesc}>{page.tagline}</span>
          </LandingLink>
        ))}
      </nav>

      <button
        type="button"
        className={styles.homeVideoToggle}
        onClick={togglePlayback}
        aria-label={paused ? 'Play background video' : 'Pause background video'}
      >
        {paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
      </button>
    </div>
  );
}

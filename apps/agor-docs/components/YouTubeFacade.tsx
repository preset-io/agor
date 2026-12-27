'use client';

import { useState } from 'react';
import styles from './YouTubeFacade.module.css';

type Props = {
  videoId: string;
  title: string;
};

/**
 * Click-to-load YouTube embed. Until the visitor presses play, only the
 * thumbnail and a play button render, so the page loads no YouTube scripts.
 * The player comes from youtube-nocookie.com and autoplays once loaded,
 * since the click was the request to play.
 */
export function YouTubeFacade({ videoId, title }: Props) {
  const [playing, setPlaying] = useState(false);

  return (
    <div className={styles.frame}>
      {playing ? (
        <iframe
          className={styles.player}
          src={`https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0`}
          title={title}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
        />
      ) : (
        <button
          type="button"
          className={styles.poster}
          onClick={() => setPlaying(true)}
          aria-label={`Play video: ${title}`}
        >
          {/* biome-ignore lint/performance/noImgElement: remote YouTube thumbnail, no next/image domain config */}
          <img
            className={styles.thumb}
            src={`https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`}
            alt=""
            decoding="async"
          />
          <span className={styles.play} aria-hidden="true">
            <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false">
              <title>Play</title>
              <path d="M8 5v14l11-7z" fill="currentColor" />
            </svg>
          </span>
        </button>
      )}
    </div>
  );
}

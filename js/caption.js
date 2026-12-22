/*! (C) The Hyperaudio Project. MIT @license: en.wikipedia.org/wiki/MIT_License. */
/*! Version 2.3.1 */
'use strict';

const caption = function () {
  const cap = {};

  function formatSeconds(seconds) {
    if (typeof seconds === 'number') {
      //console.log("seconds = "+seconds);
      return new Date(seconds.toFixed(3) * 1000).toISOString().substring(11, 23);
    } else {
      console.log(`warning - attempting to format the non number: ${seconds}`);
      return null;
    }
  }

  function convertTimecodeToSrt(timecode) {
    //the same as VTT format but milliseconds separated by a comma
    return timecode.substring(0, 8) + ',' + timecode.substring(9, 12);
  }

  // Inverse of formatSeconds: "HH:MM:SS.mmm" -> seconds (number).
  function timecodeToSeconds(timecode) {
    if (typeof timecode !== 'string') {
      return NaN;
    }
    const parts = timecode.split(':');
    if (parts.length !== 3) {
      return NaN;
    }
    return (parseInt(parts[0], 10) * 3600) + (parseInt(parts[1], 10) * 60) + parseFloat(parts[2]);
  }

  // options (all optional; with none given the output is what it always was):
  //   detectAbbreviations  true: a dotted abbreviation ("e.g.", "U.S.", "p.m.")
  //                        ends a sentence only when the next word starts with
  //                        a capital, and a lone initial ("J.") never does
  //   abbreviations        words that never end a sentence however they are
  //                        followed - titles such as "Dr." or "Prof.", which
  //                        no rule can tell from a sentence end. An array or
  //                        Set; case and the trailing full stop are ignored.
  //                        Language-specific, so the caller supplies them.
  //   joinSentences        true: a short sentence shares the caption before it
  //                        when the WHOLE sentence fits there. A sentence is
  //                        never split in order to fill a caption, and never
  //                        joined across a speaker label or a long pause.
  //   maxJoinGap           seconds of silence that still allow a join (default 1)
  //   paragraphBreaks      true: a new paragraph always starts a new caption
  //   dualSpeakers         true: two short sentences from different speakers may
  //                        share a caption, in the Netflix form - two speakers
  //                        at most, one per line, each line opening with a
  //                        hyphen. The hyphen marks two speakers SHARING a
  //                        caption, not a change of speaker: a caption with
  //                        one speaker never has one. paragraphBreaks wins.
  //   leadSentences        true: a short sentence that could not join the
  //                        caption before it leads the long sentence after
  //                        it, when both are one speaker's and close in time.
  //
  // Every cue in the result's data carries `speakers`: the speaker of each of
  // its lines, '' where the transcript names none.
  cap.init = function (transcriptId, playerId, maxLength, minLength, label, srclang, parent, options) {

    const opts = options || {};
    const detectAbbreviations = opts.detectAbbreviations === true;
    const normaliseAbbreviation = (text) => String(text).toLowerCase().replace(/\.$/, '');
    const abbreviationSet = opts.abbreviations
      ? new Set(Array.from(opts.abbreviations, normaliseAbbreviation))
      : null;
    const joinSentences = opts.joinSentences === true;
    const paragraphBreaks = opts.paragraphBreaks === true;
    const maxJoinGap = typeof opts.maxJoinGap === 'number' && opts.maxJoinGap >= 0 ? opts.maxJoinGap : 1;
    const dualSpeakers = opts.dualSpeakers === true;
    const leadSentences = opts.leadSentences === true;

    let transcript = document.getElementById(transcriptId);

    if (parent) {
      const parser = new DOMParser();
      const doc = parser.parseFromString(parent.innerHTML, 'text/html');
      transcript = doc.getElementById(transcriptId);
    }

    const words = transcript.querySelectorAll('[data-m]');
    const data = {};
    data.segments = [];

    function segmentMeta(speaker, start, duration, chars) {
      this.speaker = speaker;
      this.start = start;
      this.duration = duration;
      this.chars = chars;
      this.words = [];
    }

    function wordMeta(start, duration, text) {
      this.start = start;
      this.duration = duration;
      this.text = text;
    }

    let thisWordMeta;
    let thisSegmentMeta = null;

    // defaults
    let maxLineLength = 37;
    let minLineLength = 21;
    const maxWordDuration = 2; //seconds

    // Timing safeguards (applied after segmentation, before serialisation).
    // These only ever EXTEND a cue that is too short to read comfortably,
    // using the silent gap before the next cue. They never alter the text,
    // the cue order/count, or the line splitting, and never create overlaps,
    // so the VTT/SRT format and the segmentation are unchanged.
    // To disable: set readingSpeedCps = Infinity and minCaptionDuration = 0.
    const readingSpeedCps = 17;    // max characters/second a viewer can read (Netflix/BBC ~ 15-17)
    const minCaptionDuration = 1;  // seconds - shortest time a cue should stay on screen
    const minCaptionGap = 0.04;    // seconds - gap preserved before the next cue when extending

    // Orphan handling: a short trailing fragment (e.g. a lone word like "cloud.")
    // left over at the end of a sentence is folded back into the previous caption
    // of the SAME sentence instead of being stranded on its own line/cue, as long
    // as the resulting line stays within orphanLineTolerance of maxLineLength.
    // To disable: set orphanMaxWords = 0 and orphanMaxChars = 0.
    const orphanMaxWords = 1;       // fold back leftovers of at most this many words...
    const orphanMaxChars = 14;      // ...or at most this many visible characters
    const orphanLineTolerance = 12; // chars the merged line may exceed maxLineLength by

    let captionsVtt = 'WEBVTT\n';
    let captionsSrt = '';

    const endSentenceDelimiter = /[\.。?؟!]/g;
    const midSentenceDelimiter = /[,、–，،و:，…‥]/g;

    // A full stop is not always the end of a sentence. Only "." is ambiguous:
    // ? ! 。 ؟ close the sentence whatever the word is.
    const startsWithCapital = (text) => /^[^\p{L}\p{N}]*\p{Lu}/u.test(text || '');
    function endsSentence(text, nextText) {
      const token = text.replace(/\s/g, '');
      if (!token.slice(-1).match(endSentenceDelimiter)) return false;
      if (token.slice(-1) !== '.') return true;
      const core = token.replace(/^[^\p{L}\p{N}]+/u, ''); // opening quotes and brackets
      if (abbreviationSet !== null && abbreviationSet.has(normaliseAbbreviation(core))) {
        return false; // a listed title: never a sentence end
      }
      if (detectAbbreviations) {
        // a lone initial, "J. Smith" - but "I." is a word, and ends sentences
        if (/^\p{Lu}\.$/u.test(core) && core !== 'I.') return false;
        // "e.g.", "U.S.", "p.m.", "Ph.D.": these can legitimately close a
        // sentence ("We left at 5 p.m. Then it rained."), and the capital
        // that follows is the only sign of it
        if (/^(?:\p{L}{1,2}\.){2,}$/u.test(core)) return nextText === null || startsWithCapital(nextText);
      }
      return true;
    }

    // the text of the next spoken word, or null when a speaker label or the
    // end of the transcript comes first (either closes the sentence anyway)
    function nextSpokenText(index) {
      const next = words[index + 1];
      if (next === undefined || next.classList.contains('speaker')) return null;
      return next.textContent;
    }

    const paragraphOf = (word) => (typeof word.closest === 'function' ? word.closest('p') : null);
    let lastParagraph = null;

    if (!isNaN(maxLength) && maxLength != null) {
      maxLineLength = maxLength;
    }

    if (!isNaN(minLength) && minLength != null) {
      minLineLength = minLength;
    }

    // A label as the transcript writes it ("[Ann] ", "Ann: ") to a name.
    const speakerName = (label) => String(label).trim().replace(/^\[(.*)\]$/, '$1').replace(/:$/, '').trim();
    // Only the sentence a label opens has `speaker` set; the name is carried
    // through the rest of the turn here, so every caption knows whose it is.
    let currentSpeaker = '';

    words.forEach((word, i) => {
      if (thisSegmentMeta === null) {
        // create segment meta object
        thisSegmentMeta = new segmentMeta('', null, 0, 0, 0);
      }
      thisSegmentMeta.speakerName = currentSpeaker;

      if (word.classList.contains('speaker')) {
        // checking that this is not a new segment AND a new empty segment wasn't already created
        if (thisSegmentMeta !== null && thisSegmentMeta.start !== null) {
          data.segments.push(thisSegmentMeta); // push the previous segment because it's a new speaker
          thisSegmentMeta = new segmentMeta('', null, 0, 0, 0);
        }

        // textContent, not innerText: identical for plain transcript spans,
        // doesn't force a layout pass, and works in jsdom for tests.
        thisSegmentMeta.speaker = word.textContent;
        currentSpeaker = speakerName(word.textContent);
        thisSegmentMeta.speakerName = currentSpeaker;
      } else {
        // A new paragraph (paragraphBreaks): close the sentence in hand, so no
        // caption runs across the break even where the paragraph ended without
        // punctuation, and mark the segment so nothing is joined onto it.
        const paragraph = paragraphOf(word);
        const newParagraph = paragraphBreaks && lastParagraph !== null && paragraph !== lastParagraph;
        lastParagraph = paragraph;
        if (newParagraph) {
          if (thisSegmentMeta.start !== null) {
            data.segments.push(thisSegmentMeta);
            thisSegmentMeta = new segmentMeta('', null, 0, 0, 0);
            thisSegmentMeta.speakerName = currentSpeaker;
          }
          thisSegmentMeta.paragraphStart = true;
        }

        let thisStart = parseInt(word.getAttribute('data-m'), 10) / 1000;
        let thisDuration = parseInt(word.getAttribute('data-d'), 10) / 1000;

        if (isNaN(thisStart)) {
          thisStart = 0;
        }

        // data-d (duration) is an optional attribute, if it doesn't exist
        // use the start time of the next word (if it exists) or for the last word
        // pick a sensible duration.

        if (isNaN(thisDuration)) {
          if (i < (words.length - 1)) {
            thisDuration = (parseInt(words[i + 1].getAttribute('data-m') - 1, 10) / 1000) - thisStart;
            if (thisDuration > maxWordDuration) {
              thisDuration = maxWordDuration;
            }
            if (thisDuration < 0) {
              // the next word's data-m can sit at or before this word's
              // (duplicate stamps on split tokens, or out-of-order times after
              // edits) — a negative duration would invert the cue downstream
              thisDuration = 0;
            }
          } else {
            thisDuration = 5; // sensible default for the last word
          }
        }

        const thisText = word.textContent;

        thisWordMeta = new wordMeta(thisStart, thisDuration, thisText);

        if (thisSegmentMeta.start === null) {
          thisSegmentMeta.start = thisStart;
          thisSegmentMeta.duration = 0;
          thisSegmentMeta.chars = 0;
        }

        thisSegmentMeta.duration += thisDuration;
        thisSegmentMeta.chars += thisText.length;

        thisSegmentMeta.words.push(thisWordMeta);

        if (endsSentence(thisText, nextSpokenText(i))) {
          data.segments.push(thisSegmentMeta);
          thisSegmentMeta = null;
        }
      }
    });

    // Don't drop a trailing segment whose last word never hit a sentence
    // delimiter — e.g. a transcript that ends mid-sentence (#258).
    if (thisSegmentMeta !== null && thisSegmentMeta.start !== null) {
      data.segments.push(thisSegmentMeta);
    }

    //console.log(data.segments);

    function captionMeta(start, stop, text) {
      this.start = start;
      this.stop = stop;
      this.text = text;
      this.speakers = []; // the speaker of each line; filled in once the lines are final
    }

    const captions = [];
    let thisCaption = null;

    // Where each caption's speech really ends, in seconds - the pause before
    // the next sentence is measured from here, not from a stop time that the
    // timing safeguards may later extend.
    const speechEnd = new Map();

    // Whose each caption is, and which captions hold nothing but whole
    // sentences - only those may become one side of a dual-speaker caption.
    const owner = new Map();
    const lineSpeakers = new Map(); // set only where the lines differ
    const wholeSentences = new Set();
    const claim = (segment, from) => {
      for (let c = from; c < captions.length; c++) owner.set(captions[c], segment.speakerName);
    };

    // dualSpeakers: a short sentence that opens another speaker's turn shares
    // the one-line caption before it - "-to start?" / "-Sure." Each line is
    // one speaker's whole sentences, and the hyphens count towards its length.
    function joinAsSecondSpeaker(prev, segment, text, segmentStop) {
      if (!dualSpeakers || paragraphBreaks) return false;
      if (!wholeSentences.has(prev) || lineSpeakers.has(prev)) return false;
      const first = prev.text.replace(/\n+$/, '');
      if (first.includes('\n')) return false;
      if (('-' + first).length > maxLineLength || ('-' + text).length > maxLineLength) return false;
      // Each side is a sentence, closed by its own punctuation. A segment a
      // label closed mid-sentence - "This", where a diarizer gave the one
      // word of "This is Marusa." to the other speaker - is a fragment, and
      // keeps its own caption on either side (hyperaudio-lite-editor#749).
      const closes = (line) => endsSentence(line.trim().split(/\s+/).pop(), null);
      if (!closes(first) || !closes(text)) return false;
      lineSpeakers.set(prev, [owner.get(prev) || '', segment.speakerName]);
      prev.text = '-' + first + '\n-' + text;
      prev.stop = formatSeconds(segmentStop);
      speechEnd.set(prev, segmentStop);
      return true;
    }

    // joinSentences: put a whole short sentence into the caption before it.
    // On the same line when it fits there, else as the second line of a
    // one-line caption. Never across a paragraph that must break or a pause
    // longer than maxJoinGap, and across a speaker label only as the second
    // speaker of a dual-speaker caption.
    function joinToPrevious(segment, text, segmentStop) {
      const prev = captions[captions.length - 1];
      if (prev === undefined || segment.paragraphStart === true) return false;
      const prevEnd = speechEnd.get(prev);
      if (prevEnd === undefined || segment.start - prevEnd > maxJoinGap) return false;
      // A label always ends ordinary joining, as it did in 2.2.0. What it may
      // do now is open the second line of a dual-speaker caption - when it
      // really is another speaker, not the same name written again.
      if (segment.speaker !== '') {
        return segment.speakerName !== (owner.get(prev) || '')
          && joinAsSecondSpeaker(prev, segment, text, segmentStop);
      }
      if (!joinSentences) return false;
      // further sentences of a dual-speaker caption's second speaker go on
      // their line; the first speaker's line is closed
      if (lineSpeakers.has(prev) && lineSpeakers.get(prev)[1] !== segment.speakerName) return false;

      const lines = prev.text.replace(/\n+$/, '').split('\n');
      const last = lines[lines.length - 1];
      if ((last + text).length <= maxLineLength) {
        lines[lines.length - 1] = last + text;
      } else if (lines.length === 1) {
        lines.push(text);
      } else {
        return false;
      }
      // a one-line caption ends in a newline, a two-line one does not
      prev.text = lines.length === 1 ? lines[0] + '\n' : lines.join('\n');
      prev.stop = formatSeconds(segmentStop);
      speechEnd.set(prev, segmentStop);
      return true;
    }

    data.segments.forEach((segment, i, arr) => {
      // Captions pushed from here on belong to this segment (one sentence,
      // one speaker) - used to fold a trailing orphan word back safely.
      const segmentStartCount = captions.length;

      // If the entire segment fits on a line, add it to the captions.
      if (segment.chars < maxLineLength) {

        // Prefer the last word's actual end time over the accumulated
        // duration, which only sums word durations and undercounts the
        // segment whenever there are silent gaps between words.
        const lastWord = segment.words[segment.words.length - 1];
        let segmentStop;
        if (lastWord !== undefined && !isNaN(lastWord.start + lastWord.duration)) {
          segmentStop = lastWord.start + lastWord.duration;
        } else if (segment.duration > 0) {
          segmentStop = segment.start + segment.duration;
        } else if (i + 1 < arr.length) {
          segmentStop = arr[i + 1].start;
        } else {
          segmentStop = segment.start + 5;
        }

        const segmentText = segment.words.map((word) => word.text).join('');
        if (joinToPrevious(segment, segmentText, segmentStop)) {
          return; // the sentence went into the caption before it
        }

        // leadSentences: nothing behind to join, and the same speaker's next
        // sentence is too long for one line - lay the two out as one run, so
        // "Sure." opens that sentence's first caption instead of standing
        // alone. The long sentence is divided across captions either way.
        const next = arr[i + 1];
        if (leadSentences && next !== undefined && segment.chars < minLineLength
            && next.speaker === '' && next.paragraphStart !== true
            && next.chars >= maxLineLength && next.start - segmentStop <= maxJoinGap) {
          next.words = segment.words.concat(next.words);
          next.chars += segment.chars;
          next.duration += segment.duration;
          next.start = segment.start;
          next.speaker = segment.speaker;               // it opens the turn now, if this did
          next.paragraphStart = segment.paragraphStart;
          return;
        }

        thisCaption = new captionMeta(
          formatSeconds(segment.start),
          formatSeconds(segmentStop),
          '',
        );

        thisCaption.text = segmentText + '\n';
        //console.log("0. pushing because the whole segment fits on a line!");
        //console.log(thisCaption);
        captions.push(thisCaption);
        speechEnd.set(thisCaption, segmentStop);
        wholeSentences.add(thisCaption);
        claim(segment, segmentStartCount);
        thisCaption = null;
      } else {
        // The number of chars in this segment is longer than our single line maximum

        let charCount = 0;
        let lineText = '';
        let firstLine = true;
        let lastOutTime;
        let lastInTime = null;

        segment.words.forEach((word, index) => {
          const lastChar = word.text.replace(/\s/g, '').slice(-1);

          if (lastInTime === null) {
            // if it doesn't exist yet set the caption start time to the word's start time.
            lastInTime = word.start;
          }

          // Are we over the minimum length of a line and hitting a good place to split mid-sentence?
          if (charCount + word.text.length > minLineLength && lastChar.match(midSentenceDelimiter)) {
            if (firstLine === true) {
              thisCaption = new captionMeta(
                formatSeconds(lastInTime),
                formatSeconds(word.start + word.duration),
                '',
              );
              thisCaption.text += lineText + word.text + '\n';

              //check for last word in segment, if it is we can push a one line caption, if not – move on to second line

              if (index + 1 >= segment.words.length) {
                //console.log("1. pushing because we're at a good place to split, we're on the first line but it's the last word of the segment.");
                //console.log(thisCaption);
                captions.push(thisCaption);
                thisCaption = null;
              } else {
                firstLine = false;
              }
            } else {
              // We're on the second line ... we're over the minimum chars and in a good place to split – let's push the caption

              thisCaption.stop = formatSeconds(word.start + word.duration);
              thisCaption.text += lineText + word.text;
              //console.log("2. pushing because we're on the second line and have a good place to split");
              //console.log(thisCaption);
              captions.push(thisCaption);
              thisCaption = null;
              firstLine = true;
            }

            // whether first line or not we should reset ready for a new caption
            charCount = 0;
            lineText = '';
            lastInTime = null;
          } else {
            // we're not over the minimum length with a suitable splitting point

            // If we add this word are we over the maximum?
            if (charCount + word.text.length > maxLineLength) {
              if (firstLine === true) {
                if (lastOutTime === undefined) {
                  lastOutTime = word.start + word.duration;
                }

                thisCaption = new captionMeta(formatSeconds(lastInTime), formatSeconds(lastOutTime), '');
                thisCaption.text += lineText + '\n';

                // It's just the first line so we should only push a new caption if it's the very last word!

                if (index >= segment.words.length) {
                  captions.push(thisCaption);
                  thisCaption = null;
                } else {
                  firstLine = false;
                }
              } else {
                // We're on the second line and since we're over the maximum with the next word we should push this caption!

                thisCaption.stop = formatSeconds(lastOutTime);
                thisCaption.text += lineText;

                captions.push(thisCaption);

                thisCaption = null;
                firstLine = true;
              }

              // do the stuff we need to do to start a new line
              charCount = word.text.length;
              lineText = word.text;
              lastInTime = word.start; // Why do we do this??????
            } else {
              // We're not over the maximum with this word, update the line length and add the word to the text

              charCount += word.text.length;
              lineText += word.text;
            }
          }

          // for every word update the lastOutTime
          lastOutTime = word.start + word.duration;
        });

        // we're out of words for this segment - decision time!
        if (thisCaption !== null) {
          // The caption had been started, time to add whatever text we have and add a stop point
          thisCaption.stop = formatSeconds(lastOutTime);
          thisCaption.text += lineText;
          //console.log("3. pushing at end of segment when new caption HAS BEEN created");
          //console.log(thisCaption);
          captions.push(thisCaption);
          thisCaption = null;
        } else {
          // caption hadn't been started yet - the loop pushed the last caption and
          // left a fragment behind. Rather than strand a lone word like "cloud." in
          // its own cue, fold it back into the previous caption of this same segment
          // when it is short enough and the merged line stays within tolerance.
          if (lastInTime !== null) {
            const orphanText = lineText.replace(/\s+/g, ' ').trim();
            const orphanWords = orphanText === '' ? 0 : orphanText.split(' ').length;
            const isOrphan = orphanWords > 0 &&
              (orphanWords <= orphanMaxWords || orphanText.length <= orphanMaxChars);
            const prev = captions[captions.length - 1];

            let merged = false;
            if (isOrphan && captions.length > segmentStartCount && prev !== undefined) {
              // append the fragment to the previous caption's last line
              const prevLines = prev.text.replace(/\n+$/, '').split('\n');
              const lastLine = prevLines[prevLines.length - 1].replace(/\s+$/, '');
              const candidate = `${lastLine} ${orphanText}`.trim();
              if (candidate.length <= maxLineLength + orphanLineTolerance) {
                prevLines[prevLines.length - 1] = candidate;
                prev.text = prevLines.join('\n');
                prev.stop = formatSeconds(lastOutTime); // extend timing to cover the folded word
                merged = true;
              }
            }

            if (!merged) {
              thisCaption = new captionMeta(formatSeconds(lastInTime), formatSeconds(lastOutTime), lineText);
              //console.log("4. pushing at end of segment when new caption has yet to be created");
              //console.log(thisCaption);
              captions.push(thisCaption);
              thisCaption = null;
            }
          }
        }

        // the sentence's last caption ends where its last word does
        if (captions.length > segmentStartCount && lastOutTime !== undefined) {
          speechEnd.set(captions[captions.length - 1], lastOutTime);
        }
        claim(segment, segmentStartCount);
      }
    });

    // the speaker of each line, now that the lines are final
    captions.forEach((caption) => {
      const lineCount = caption.text.replace(/\n+$/, '').split('\n').length;
      caption.speakers = lineSpeakers.get(caption) || new Array(lineCount).fill(owner.get(caption) || '');
    });

    // Enforce a comfortable minimum on-screen time for each cue. A cue is
    // extended (never shortened) so it lasts at least minCaptionDuration and
    // long enough to read its text at readingSpeedCps, but only as far as the
    // next cue's start (minus minCaptionGap) so cues never overlap. The final
    // cue can extend freely. Cues already long enough are left untouched.
    function applyTimingSafeguards(caps) {
      for (let c = 0; c < caps.length; c++) {
        const start = timecodeToSeconds(caps[c].start);
        let stop = timecodeToSeconds(caps[c].stop);
        if (isNaN(start) || isNaN(stop)) {
          continue; // skip malformed cues
        }

        // An inverted or zero-length cue (stop <= start) — zero/duplicate word
        // durations, or out-of-order times after edits — is REPAIRED rather
        // than skipped: browsers drop such cues from a VTT track, and some SRT
        // consumers reject the whole file. Treating its stop as the start lets
        // the extension below give it a readable length.
        if (stop <= start) {
          stop = start;
        }

        // visible characters, counting a single space per line break
        const chars = caps[c].text.replace(/\s+/g, ' ').trim().length;
        const needed = Math.max(minCaptionDuration, chars / readingSpeedCps);

        if (stop - start >= needed) {
          continue; // already comfortable
        }

        let desiredStop = start + needed;

        if (c + 1 < caps.length) {
          const nextStart = timecodeToSeconds(caps[c + 1].start);
          if (!isNaN(nextStart)) {
            const maxStop = nextStart - minCaptionGap;
            if (desiredStop > maxStop) {
              desiredStop = maxStop;
            }
          }
        }

        // never emit stop <= start, even when the next cue starts at or before
        // this one (out-of-order cue starts) — a minimal cue beats a dropped one
        if (desiredStop <= start) {
          desiredStop = start + minCaptionGap;
        }

        if (desiredStop > stop) {
          caps[c].stop = formatSeconds(desiredStop);
        }
      }
    }

    applyTimingSafeguards(captions);

    //console.log("start creating captions");

    captions.forEach((caption, i) => {
      captionsVtt += `\n${caption.start} --> ${caption.stop}\n${caption.text}\n`;
      //console.log(caption.start + ' --> ' + caption.stop + '\n' + caption.text);
      captionsSrt += `\n${i + 1}\n${convertTimecodeToSrt(caption.start)} --> ${convertTimecodeToSrt(caption.stop)}\n${caption.text}\n`;
    });

    const video = document.getElementById(playerId);

    if (video !== null) {
      const applyCaptions = function () {
        const track = document.getElementById(`${playerId}-vtt`);

        if (track !== null) {
          track.kind = 'captions';

          if (label !== undefined) {
            track.label = label;
          }

          if (srclang !== undefined) {
            track.srclang = srclang;
          }

          track.src = `data:text/vtt,${encodeURIComponent(captionsVtt)}`;
          if (video.textTracks[0] !== undefined) {
            video.textTracks[0].mode = 'showing';
          }
        }
      };

      if (video.readyState >= 1 /* HAVE_METADATA */) {
        applyCaptions();
      } else {
        // currentSrc can still be empty (or refer to the previous resource).
        // Capture the requested source, including alternatives in <source> tags.
        const mediaObject = video.srcObject;
        const sources = video.src ? [video.src] :
          Array.from(video.querySelectorAll(':scope > source[src]'), source => source.src);
        if (!sources.length && video.currentSrc) sources.push(video.currentSrc);

        video.addEventListener('loadedmetadata', function () {
          // With no source at init, keep supporting attachment to the first load.
          const sameMedia = mediaObject ? video.srcObject === mediaObject :
            !sources.length || (!video.srcObject && sources.includes(video.currentSrc || video.src));
          if (sameMedia) applyCaptions();
        }, { capture: true, once: true });
      }

      if (video.textTracks !== undefined && video.textTracks[0] !== undefined) {
        video.textTracks[0].mode = 'showing';
      }
    }

    function captionsObj(vtt, srt, data) {
      // clean up – remove any double blank lines
      // and blank line at the start of srt

      if (srt.charAt(0) !== '1') {
        srt = srt.slice(1);
      }

      this.vtt = vtt.replaceAll('\n\n\n', '\n\n');
      this.srt = srt.replaceAll('\n\n\n', '\n\n');
      this.data = captions;
    }

    return new captionsObj(captionsVtt, captionsSrt, captions);
  };

  return cap;
};

// Export for testing or module usage
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { caption };
}

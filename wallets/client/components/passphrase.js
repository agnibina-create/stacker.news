import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'react-bootstrap'
import classNames from 'classnames'
import copy from 'clipboard-copy'
import { useMe } from '@/components/me'
import { ObstacleButtons } from '@/components/obstacle'
import { useShowModal } from '@/components/modal'
import { useToast } from '@/components/toast'
import { useGenerateRandomKey, useKeySalt, useSetKey } from '@/wallets/client/hooks/crypto'
import { deriveKey, PASSPHRASE_WORD_COUNT as WORD_COUNT } from '@/wallets/lib/crypto'
import { useSingleFlight } from '@/components/use-single-flight'
import { useDisablePassphraseExport, useWalletEncryptionUpdate, useWalletReset } from '@/wallets/client/hooks/query'
import bip39Words from '@/lib/bip39-words'
import { shuffleArray } from '@/lib/rand'
import shared from '@/wallets/client/components/wallet.module.css'
import styles from './passphrase.module.css'
import ClipboardIcon from '@/svgs/clipboard-line.svg'
import EyeIcon from '@/svgs/eye-line.svg'
import EyeCloseIcon from '@/svgs/eye-close-line.svg'
import CheckIcon from '@/svgs/check-line.svg'
import KeyIcon from '@/svgs/key-line.svg'
import RefreshIcon from '@/svgs/refresh-line.svg'

// split free text into lowercase words; the single tokenizer for every entry
// route (typing, paste, dictation, password-manager fill) so they can't drift
function tokenize (str) {
  return str.toLowerCase().split(/\s+/).filter(Boolean)
}

// sample 3 positions to confirm and mix their words with 5 decoys.
// positions and decoys only gate UX (proving the user saved the phrase);
// they aren't secret material, so Math.random is fine here.
function buildChallenge (words) {
  const indices = shuffleArray(words.map((_, i) => i))

  // prefer positions with pairwise distinct words so every slot has exactly one right chip
  // (the phrase is sampled with replacement, so duplicate words happen)
  const positions = []
  for (const i of indices) {
    if (!positions.some(p => words[p] === words[i])) positions.push(i)
    if (positions.length === 3) break
  }
  while (positions.length < 3) {
    positions.push(indices.find(i => !positions.includes(i)))
  }
  positions.sort((a, b) => a - b)

  const decoys = []
  while (decoys.length < 5) {
    const word = bip39Words[Math.floor(Math.random() * bip39Words.length)]
    if (!words.includes(word) && !decoys.includes(word)) decoys.push(word)
  }

  const bank = shuffleArray([...positions.map(p => words[p]), ...decoys])
  return { words, positions, bank }
}

function formatPosition (position) {
  return String(position + 1).padStart(2, '0')
}

// real but visually-collapsed fields: password managers only interact with real
// fields and match saved credentials by field signature, so the save (setup)
// and fill (unlock) forms must render identical username/passphrase fields
function PmBridgeFields ({ username, passphrase, newPassphrase = false, onChange, onAnimationStart }) {
  return (
    <>
      <input
        className={styles.pmField}
        type='text'
        name='username'
        autoComplete='username'
        value={username}
        readOnly
        tabIndex={-1}
        aria-hidden='true'
      />
      <input
        className={styles.pmField}
        type='password'
        name='passphrase'
        autoComplete={newPassphrase ? 'new-password' : 'current-password'}
        value={passphrase}
        readOnly={newPassphrase}
        onChange={onChange}
        onAnimationStart={onAnimationStart}
        tabIndex={-1}
        aria-hidden='true'
      />
    </>
  )
}

export function WalletPassphrasePrompt ({ onSuccess }) {
  const { me } = useMe()
  const setKey = useSetKey()
  const disablePassphraseExport = useDisablePassphraseExport()
  const generateRandomKey = useGenerateRandomKey()
  const walletReset = useWalletReset()
  const hash = me?.privates?.vaultKeyHash ?? null
  const salt = useKeySalt()
  const showModal = useShowModal()
  const toaster = useToast()

  const [words, setWords] = useState(() => Array(WORD_COUNT).fill(''))
  // what the password manager last filled: { count, filled } — filled means it
  // was written into the grid (a full phrase, or a partial fill of an empty grid)
  const [pmFill, setPmFill] = useState(null)
  const [masked, setMasked] = useState(false)
  // the mask is nonstandard CSS; don't offer a toggle that would fail open
  const [maskSupported, setMaskSupported] = useState(false)
  const [unlockError, setUnlockError] = useState(null)
  const inputRefs = useRef([])
  const pendingAutofillRead = useRef(null)

  useEffect(() => {
    setMaskSupported(window.CSS?.supports?.('-webkit-text-security', 'disc') ?? false)
  }, [])

  const disarmAutofillRead = () => {
    if (!pendingAutofillRead.current) return
    window.removeEventListener('click', pendingAutofillRead.current)
    window.removeEventListener('keydown', pendingAutofillRead.current)
    pendingAutofillRead.current = null
  }

  useEffect(() => () => disarmAutofillRead(), [])

  // the collapsed PM field's value; also what the echo guard below compares against
  const pmFieldValue = words.filter(Boolean).join(' ')

  const focusSlot = (idx, caret) => {
    const input = inputRefs.current[idx]
    if (!input) return
    input.focus()
    const pos = caret === 'start' ? 0 : input.value.length
    input.setSelectionRange(pos, pos)
  }

  const fillWords = (tokens, from = 0) => {
    // a full phrase belongs at the start no matter where it was pasted or filled
    if (tokens.length >= WORD_COUNT) from = 0
    tokens = tokens.slice(0, WORD_COUNT - from)
    if (!tokens.length) return
    setUnlockError(null)
    const next = [...words]
    tokens.forEach((t, i) => { next[from + i] = t })
    setWords(next)
    const empty = next.findIndex(w => !w)
    focusSlot(empty === -1 ? WORD_COUNT - 1 : empty)
  }

  // the collapsed current-password field is what password managers fill;
  // the grid is a view of it: machines read the line, humans read the grid
  const onPmFieldChange = (e) => {
    // the deferred autofill read is superseded once the value arrives by any route
    disarmAutofillRead()
    const tokens = tokenize(e.target.value)
    if (!tokens.length) {
      setPmFill(null)
      return
    }
    // the field's value is derived from the grid — ignore its own echo
    if (tokens.join(' ') === pmFieldValue) return
    // only bip39 words may enter the grid (every real phrase, full or truncated,
    // is bip39 by construction), so a stray stored secret — an API key, a
    // security answer, a diceware password — never surfaces in a visible slot.
    // a full 12-word phrase replaces the grid; shorter fills land only on an
    // empty grid; anything else is reported but not written
    const fillable = tokens.every(t => bip39Words.includes(t)) &&
      (tokens.length === WORD_COUNT ||
        (tokens.length >= 2 && tokens.length < WORD_COUNT && words.every(w => !w)))
    if (fillable) fillWords(tokens)
    setPmFill({ count: tokens.length, filled: fillable })
  }
  // the deferred autofill read below outlives this render; the ref keeps it
  // pointed at the handler (and grid state) of the render it fires in
  const pmFieldChange = useRef(null)
  pmFieldChange.current = onPmFieldChange

  const onPmFieldAnimationStart = (e) => {
    // the autofillStart animation only runs on :-webkit-autofill (see module css)
    if (e.animationName !== styles.autofillStart) return
    const target = e.target
    if (target.value) {
      onPmFieldChange({ target })
      return
    }
    // Chrome previews autofill without exposing the value until a user gesture
    if (pendingAutofillRead.current) return
    const read = () => {
      // stay armed: gestures can fire before Chrome commits the previewed value
      if (!target.value) return
      // yield so the gesture's own input event lands first — a keystroke into a
      // slot must not be preempted by the fill (and its onSlotChange disarms us)
      setTimeout(() => {
        if (!pendingAutofillRead.current) return
        // onPmFieldChange's disarm removes this listener
        pmFieldChange.current({ target })
      }, 0)
    }
    pendingAutofillRead.current = read
    window.addEventListener('click', read)
    window.addEventListener('keydown', read)
  }

  const onSlotChange = (i, e) => {
    setUnlockError(null)
    setPmFill(null)
    // typing is an explicit choice of manual entry: retire the deferred read
    disarmAutofillRead()
    const value = e.target.value
    const tokens = tokenize(value)
    const joined = tokens.join('')
    // a stray space committed inside an existing word rejoins it in place —
    // checked before spreading, so an empty next slot can't split the word
    if (tokens.length > 1 && joined === words[i]) {
      setWords(prev => {
        const next = [...prev]
        next[i] = joined
        return next
      })
      return
    }
    // mobile autofill, dictation, and IME commits deliver multi-word text through
    // the input event rather than as a paste; spread only into empty slots so a
    // stray mid-word space can't overwrite neighboring words
    if (tokens.length >= WORD_COUNT ||
      (tokens.length > 1 && words.slice(i + 1, i + tokens.length).every(w => !w))) {
      fillWords(tokens, i)
      return
    }
    // other multi-word input over occupied slots keeps only its first word
    // (spreading is the paste path)
    const word = tokens.length > 1 ? tokens[0] : joined
    setWords(prev => {
      const next = [...prev]
      next[i] = word
      return next
    })
    // mobile IMEs commit the space in the value instead of a ' ' keydown; only a
    // completed single word advances — multi-word fallbacks stay put for review
    if (tokens.length <= 1 && word && /\s$/.test(value) && i < WORD_COUNT - 1) focusSlot(i + 1, 'start')
  }

  const onSlotKeyDown = (i, e) => {
    // IMEs deliver real key values during composition (space = conversion key)
    if (e.nativeEvent.isComposing) return
    if (e.key === ' ') {
      e.preventDefault()
      if (words[i] && i < WORD_COUNT - 1) focusSlot(i + 1, 'start')
    } else if (e.key === 'Enter') {
      if (i < WORD_COUNT - 1) {
        // enterKeyHint 'next': advance
        e.preventDefault()
        if (words[i]) focusSlot(i + 1, 'start')
      } else if (!words.every(Boolean)) {
        // 'go' with a gap would dead-end on the disabled submit; jump to the gap
        e.preventDefault()
        focusSlot(words.findIndex(w => !w))
      }
      // last slot, complete grid: fall through to implicit submission ('go')
    } else if (e.key === 'Backspace' && !words[i] && i > 0) {
      e.preventDefault()
      focusSlot(i - 1, 'end')
    }
  }

  const onSlotPaste = (i, e) => {
    const tokens = tokenize(e.clipboardData?.getData('text') ?? '')
    if (tokens.length >= 2) {
      // preventDefault means no input event: do onSlotChange's resets here
      e.preventDefault()
      setPmFill(null)
      disarmAutofillRead()
      fillWords(tokens, i)
    }
  }

  const clearAutofill = () => {
    setWords(Array(WORD_COUNT).fill(''))
    setPmFill(null)
    setUnlockError(null)
    inputRefs.current[0]?.focus()
  }

  const [unlock, unlocking] = useSingleFlight(async () => {
    try {
      const derived = await deriveKey(words.join(' '), salt)
      if (hash !== derived.hash) {
        setUnlockError('wrong passphrase')
        return
      }
      await setKey(derived, { updateServer: false })
      await onSuccess?.()
    } catch (err) {
      console.error('failed to unlock:', err)
      setUnlockError(err.message || 'failed to unlock')
      return
    }
    disablePassphraseExport().catch(err => {
      console.error('failed to disable passphrase export:', err)
      toaster.warning('wallets unlocked, but failed to update passphrase state')
    })
  })

  const onSubmit = (e) => {
    e.preventDefault()
    if (words.every(Boolean)) unlock()
  }

  const showResetPassphraseModal = () => {
    showModal(close => (
      <div className='text-center'>
        <p className='fw-bolder'>
          Your sending wallets will be deleted and you'll be issued a new passphrase.
          Your stacker.news balance is safe either way.
        </p>
        <ObstacleButtons
          onClose={close}
          confirmText='reset'
          onConfirm={async () => {
            try {
              const { key, hash } = await generateRandomKey()
              await walletReset({ key, newKeyHash: hash })
              close()
            } catch (err) {
              console.error('failed to reset passphrase:', err)
              toaster.danger(err.message || 'failed to reset passphrase')
            }
          }}
        />
      </div>
    ))
  }

  const enteredCount = words.filter(Boolean).length

  return (
    <form className={styles.screen} onSubmit={onSubmit}>
      <div className={styles.header}>
        <div className={styles.eyebrow}>New device \ Unlock</div>
        <h3 className={styles.headline}>Enter your passphrase</h3>
        <p className={styles.subcopy}>
          The same twelve words you saved when you first set up wallets.
          Type each word in order, or paste the full phrase from a password manager.
        </p>
      </div>

      <PmBridgeFields
        username={me?.name ?? ''}
        passphrase={pmFieldValue}
        onChange={onPmFieldChange}
        onAnimationStart={onPmFieldAnimationStart}
      />

      <div>
        {pmFill && (
          <div className={classNames(styles.successBanner, !pmFill.filled && styles.mutedBanner, 'mb-2')} role='status'>
            <span className='d-inline-flex align-items-center gap-2'>
              <KeyIcon width={16} height={16} />
              {pmFill.filled
                ? 'filled from your password manager'
                : 'ignored a password manager fill: not a passphrase'}
            </span>
            <span className='d-inline-flex align-items-center gap-1'>
              {pmFill.filled && pmFill.count === WORD_COUNT && <CheckIcon width={16} height={16} />}
              {pmFill.count} / {WORD_COUNT}
            </span>
          </div>
        )}
        <div className={styles.card}>
          <div className={styles.wordGrid}>
            {words.map((word, i) => (
              <div key={i} className={styles.wordCell}>
                <span className={styles.wordIndex}>{formatPosition(i)}</span>
                <input
                  ref={el => { inputRefs.current[i] = el }}
                  className={classNames('form-control', styles.slotInput, masked && styles.slotInputMasked)}
                  type='text'
                  autoComplete='off'
                  autoCapitalize='none'
                  autoCorrect='off'
                  spellCheck={false}
                  enterKeyHint={i === WORD_COUNT - 1 ? 'go' : 'next'}
                  aria-label={`word ${i + 1}`}
                  autoFocus={i === 0}
                  value={word}
                  onChange={e => onSlotChange(i, e)}
                  onKeyDown={e => onSlotKeyDown(i, e)}
                  onPaste={e => onSlotPaste(i, e)}
                />
              </div>
            ))}
          </div>
        </div>
        <div className={classNames(styles.counterRow, 'mt-2')}>
          <span className={styles.counter}>
            <span className={styles.counterCount}>{enteredCount}</span> / {WORD_COUNT} entered
          </span>
          <span className='d-inline-flex align-items-center gap-3'>
            {pmFill?.filled && (
              <button type='button' className={shared.textButton} onClick={clearAutofill}>
                clear & type manually
              </button>
            )}
            {maskSupported && (
              <button type='button' className={shared.textButton} onClick={() => setMasked(m => !m)}>
                {masked
                  ? <EyeIcon className={styles.actionIcon} width={16} height={16} />
                  : <EyeCloseIcon className={styles.actionIcon} width={16} height={16} />}
                {masked ? 'show' : 'hide'}
              </button>
            )}
          </span>
        </div>
      </div>

      {unlockError && <div className='text-danger text-center small' aria-live='polite'>{unlockError}</div>}

      <div className={styles.ctaRow}>
        <Button
          type='submit'
          variant='primary'
          className={classNames(unlocking && 'pulse')}
          disabled={!words.every(Boolean) || unlocking}
        >
          {unlocking ? 'unlocking...' : 'unlock'}
        </Button>
      </div>

      <p className={styles.footnote}>
        No passphrase? You'll have to reset wallets and reconnect each one.
        Your stacker.news balance is safe either way.
      </p>

      <div className='text-center'>
        <button
          type='button'
          className={classNames(shared.textButton, shared.dangerTextButton, styles.resetButton)}
          onClick={showResetPassphraseModal}
        >
          reset wallets
        </button>
      </div>
    </form>
  )
}

export function WalletPassphraseSetup () {
  const { me } = useMe()
  const generateRandomKey = useGenerateRandomKey()
  const updateWalletEncryption = useWalletEncryptionUpdate()
  const toaster = useToast()

  const [candidate, setCandidate] = useState(null)
  const [generationError, setGenerationError] = useState(null)
  const [challenge, setChallenge] = useState(null)
  const [confirmed, setConfirmed] = useState(0)
  const [confirmError, setConfirmError] = useState(null)
  const [hidden, setHidden] = useState(false)
  // once a save attempt fires, the user's PM may hold this phrase; only a
  // same-phrase retry keeps a saved credential consistent with the server hash
  const [saveAttempted, setSaveAttempted] = useState(false)

  const candidateWords = useMemo(() => candidate ? tokenize(candidate.passphrase) : [], [candidate])

  useEffect(() => {
    if (candidate || generationError) return

    let cancelled = false

    generateRandomKey()
      .then(nextCandidate => {
        if (!cancelled) setCandidate(nextCandidate)
      })
      .catch(err => {
        if (cancelled) return
        console.error('failed to generate passphrase:', err)
        setGenerationError(err)
      })

    return () => {
      cancelled = true
    }
  }, [candidate, generationError, generateRandomKey])

  const regenerate = () => {
    setCandidate(null)
    setGenerationError(null)
  }

  const [savePassphrase, savingPassphrase] = useSingleFlight(async () => {
    if (!candidate) return

    try {
      await updateWalletEncryption({ key: candidate.key, hash: candidate.hash })
    } catch (err) {
      toaster.danger(err.message ? 'failed to save passphrase: ' + err.message : 'failed to save passphrase')
    }
  })

  const copyPassphrase = async () => {
    try {
      await copy(candidate.passphrase)
      toaster.success('copied')
    } catch (err) {
      console.error('failed to copy passphrase:', err)
      toaster.danger('failed to copy')
    }
  }

  const startConfirm = () => {
    setChallenge(buildChallenge(candidateWords))
    setConfirmed(0)
    setConfirmError(null)
  }

  if (generationError) {
    return (
      <div className='text-center'>
        <p className='line-height-md text-muted mt-4'>
          We could not generate a passphrase right now.
        </p>
        <div className='d-flex justify-content-center mt-3'>
          <Button variant='secondary' onClick={regenerate}>try again</Button>
        </div>
      </div>
    )
  }

  if (!candidate) {
    return <p className='line-height-md text-muted mt-4 text-center'>generating passphrase...</p>
  }

  if (challenge) {
    const confirmedWords = challenge.positions.slice(0, confirmed).map(p => challenge.words[p])
    const activeSlot = confirmed < challenge.positions.length ? confirmed : -1

    const onChipClick = (word) => {
      // also guards clicks after all three slots are confirmed
      if (activeSlot === -1) return
      const expected = challenge.words[challenge.positions[activeSlot]]
      if (word === expected) {
        setConfirmed(c => c + 1)
        setConfirmError(null)
      } else {
        setConfirmError({ position: challenge.positions[activeSlot] })
      }
    }

    // password managers offer to save the collapsed new-password field on this
    // submit — the same action that commits the hash server-side, so a saved
    // credential always corresponds to a committed key (or a retry of it)
    const onConfirmSubmit = (e) => {
      e.preventDefault()
      // programmatic submits (form.requestSubmit) bypass the disabled button
      if (confirmed < challenge.positions.length) return
      setSaveAttempted(true)
      savePassphrase()
    }

    return (
      <form autoComplete='on' className={styles.screen} onSubmit={onConfirmSubmit}>
        <PmBridgeFields username={me?.name ?? ''} passphrase={candidate.passphrase} newPassphrase />
        <div className={styles.header}>
          <div className={styles.eyebrow}>Step 2 of 2 \ Confirm</div>
          <h3 className={styles.headline}>Prove you wrote them down</h3>
          <p className={styles.subcopy}>Tap the word that belongs at each position.</p>
        </div>

        <div className={styles.slots}>
          {challenge.positions.map((position, slotIdx) => {
            const word = slotIdx < confirmed ? challenge.words[position] : null
            const isActive = slotIdx === activeSlot
            return (
              <div
                key={position}
                className={classNames(
                  shared.surfaceRow,
                  styles.slotRow,
                  isActive && shared.surfaceRowRing,
                  isActive && confirmError && styles.slotError
                )}
              >
                <span className={styles.slotLabel}>word #{formatPosition(position)}</span>
                <span className={classNames(styles.slotValue, word === null && styles.slotPlaceholder)}>
                  {word ?? (isActive ? 'tap a word below' : '—')}
                </span>
                {word !== null && <CheckIcon className={styles.slotCheck} width={18} height={18} />}
              </div>
            )
          })}
        </div>

        {confirmError && (
          <div className='text-danger text-center small' aria-live='polite'>
            that's not word #{formatPosition(confirmError.position)}
          </div>
        )}

        <div className={styles.bank}>
          {challenge.bank.map(word => {
            const used = confirmedWords.includes(word)
            return (
              <button
                key={word}
                type='button'
                className={classNames(shared.chip, styles.bankChip, used && styles.bankChipUsed)}
                disabled={used}
                onClick={() => onChipClick(word)}
              >
                {word}
              </button>
            )
          })}
        </div>

        <div className={styles.screenFooter}>
          <button type='button' className={shared.textButton} onClick={() => setChallenge(null)} disabled={savingPassphrase}>
            ← back to passphrase
          </button>
          <Button
            type='submit'
            variant='primary'
            className={classNames(savingPassphrase && 'pulse')}
            disabled={confirmed < challenge.positions.length || savingPassphrase}
          >
            {savingPassphrase ? 'opening your wallets...' : 'Open my wallets →'}
          </Button>
        </div>
      </form>
    )
  }

  return (
    <div className={styles.screen}>
      <div className={styles.header}>
        <div className={styles.eyebrow}>Step 1 of 2 \ Save</div>
        <h3 className={styles.headline}>Your passphrase is shown once</h3>
        <p className={styles.subcopy}>
          These twelve words decrypt every wallet you connect to Stacker News.
          We can't show them again or recover them for you.
        </p>
      </div>

      <div>
        <div className={styles.card}>
          <div className={classNames(styles.wordGrid, styles.wordGridFit)}>
            {candidateWords.map((word, i) => (
              <div key={i} className={styles.wordCell}>
                <span className={styles.wordIndex}>{formatPosition(i)}</span>
                <span className={styles.wordText}>{hidden ? '••••••' : word}</span>
              </div>
            ))}
          </div>
        </div>
        <div className={styles.cardActions}>
          <button type='button' className={shared.textButton} onClick={() => setHidden(h => !h)}>
            {hidden
              ? <EyeIcon className={styles.actionIcon} width={16} height={16} />
              : <EyeCloseIcon className={styles.actionIcon} width={16} height={16} />}
            {hidden ? 'show' : 'hide'}
          </button>
          <span className={styles.cardActionsDivider}>\</span>
          <button type='button' className={shared.textButton} onClick={copyPassphrase}>
            <ClipboardIcon className={styles.actionIcon} width={16} height={16} /> copy
          </button>
          {!saveAttempted && (
            <>
              <span className={styles.cardActionsDivider}>\</span>
              <button type='button' className={shared.textButton} onClick={regenerate}>
                <RefreshIcon className={styles.actionIcon} width={16} height={16} /> new words
              </button>
            </>
          )}
        </div>
      </div>

      <div className={styles.ctaRow}>
        <Button type='button' variant='primary' onClick={startConfirm}>
          I've saved them - continue
        </Button>
      </div>

      <p className={styles.footnote}>You'll be asked to confirm 3 of the 12 next.</p>
    </div>
  )
}

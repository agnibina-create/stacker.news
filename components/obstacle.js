import Button from 'react-bootstrap/Button'
import { useSingleFlight } from '@/components/use-single-flight'

/**
 * Shared button row for obstacles. Provides consistent styling. When an
 * onConfirm handler is given, it's guarded against double-clicks and both
 * buttons disable while it runs. type='submit' usages without onConfirm
 * submit their form natively and are NOT guarded (attaching the guard's
 * onClick there would suppress the submission outright).
 */
export function ObstacleButtons ({
  onClose,
  onConfirm,
  confirmText = 'confirm',
  confirmVariant = 'danger',
  cancelText = 'cancel',
  type = 'button'
}) {
  const [confirm, inFlight] = useSingleFlight(async (...args) => onConfirm?.(...args))
  return (
    <div className='d-flex justify-content-around align-items-center mt-3'>
      <Button variant='grey-medium' onClick={onClose} disabled={inFlight}>{cancelText}</Button>
      <Button variant={confirmVariant} onClick={onConfirm ? confirm : undefined} type={type} disabled={inFlight}>{confirmText}</Button>
    </div>
  )
}

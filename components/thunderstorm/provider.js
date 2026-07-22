import { createContext, useCallback, useContext, useState } from 'react'
import Thunderstorm from './index'

const ThunderstormContext = createContext(() => {})

const PRESETS = {
  strike: { intensity: 'strike' },
  settlement: {
    intensity: 'extreme',
    fog: 'light',
    duration: 2500,
    clearDuration: 2500
  }
}

export function ThunderstormProvider ({ children }) {
  const [storms, setStorms] = useState([])

  const start = useCallback((type = 'strike') => {
    const id = Date.now() + Math.random()
    setStorms(prev => [...prev, { id, props: PRESETS[type] || PRESETS.strike }])
  }, [])

  const remove = useCallback((id) => {
    setStorms(prev => prev.filter(storm => storm.id !== id))
  }, [])

  return (
    <ThunderstormContext.Provider value={start}>
      {storms.map(({ id, props }) => (
        <Thunderstorm key={id} {...props} onDone={() => remove(id)} />
      ))}
      {children}
    </ThunderstormContext.Provider>
  )
}

export function useThunderstorm () {
  return useContext(ThunderstormContext)
}

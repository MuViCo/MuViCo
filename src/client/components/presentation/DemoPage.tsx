/*
 * Serves the configured demo presentation at /demo, keeping that URL in the address bar.
 */
import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"

import PresentationPage from "."
import presentationService from "../../services/presentation"
import { useCustomToast } from "../utils/toastUtils"

const DemoPage = () => {
  const [token, setToken] = useState<string | null>(null)
  const navigate = useNavigate()
  const showToast = useCustomToast()

  useEffect(() => {
    presentationService
      .getDemoToken()
      .then(setToken)
      .catch(() => {
        showToast({
          status: "error",
          title: "Demo unavailable",
          description: "No demo presentation is configured.",
        })
        navigate("/")
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!token) return null

  return <PresentationPage shared sharedToken={token} basePath="/demo" />
}

export default DemoPage

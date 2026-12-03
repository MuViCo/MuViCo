import { ChakraProvider, Box, Container } from "@chakra-ui/react"
import { Route, Routes, Navigate, useLocation } from "react-router-dom"

import { useState, useEffect } from "react"

import theme from "./lib/theme"
import Fonts from "./lib/fonts"

import NavBar from "./components/navbar"
import FrontPage from "./components/frontpage"
import HomePage from "./components/homepage"
import PresentationPage from "./components/presentation"
import DemoPage from "./components/presentation/DemoPage"
import TermsPage from "./components/termspage"
import PrivacyPage from "./components/privacypage"
import UsersList from "./components/admin/UsersList"
import UserPresentations from "./components/admin/UserPresentations"
import Footer from "./components/footer"
import Profile from "./components/profilepage/profile"
import LoginRedirect from "./components/utils/LoginRedirect"
import authService from "./services/auth"

import type { AuthUser } from "./types"

const App = () => {
  const [user, setUser] = useState<AuthUser | null>(null)
  // const [bannerHeight, setBannerHeight] = useState(40)

  const [isInitialized, setIsInitialized] = useState(false)

  const location = useLocation()
  const isPresentation =
    location.pathname.startsWith("/presentation") ||
    location.pathname.startsWith("/shared/") ||
    /^\/demo(\/|$)/.test(location.pathname)
  const isShowMode =
    /\/(presentation|shared)\/[^/]+\/show\/?$/.test(location.pathname) ||
    /^\/demo\/show\/?$/.test(location.pathname)
  const isHome = location.pathname.startsWith("/home")
  const isProfile = location.pathname.startsWith("/profile")

  useEffect(() => {
    const loggedUser = authService.getLoggedUser()
    if (loggedUser) {
      setUser(loggedUser)
    }
    setIsInitialized(true)
  }, [])

  // The browser's native right-click menu never belongs anywhere in the
  // app - cues open their own custom menu, and everywhere else there is
  // nothing it could usefully act on.
  useEffect(() => {
    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault()
    }
    document.addEventListener("contextmenu", handleContextMenu)
    return () => document.removeEventListener("contextmenu", handleContextMenu)
  }, [])

  if (!isInitialized) {
    return <div>Loading...</div>
  }

  return (
    <ChakraProvider theme={theme}>
      <Fonts />
      {/* The presentation editor is a viewport-locked shell: its panes scroll
          internally and the page itself never grows. Every other route keeps
          the ordinary grow-and-body-scroll layout. */}
      <Box
        minH={isPresentation ? "100dvh" : "100vh"}
        h={isPresentation ? "100dvh" : undefined}
        overflow={isPresentation ? "hidden" : undefined}
        display="flex"
        flexDirection="column"
      >
        {!isShowMode && <NavBar user={user} setUser={setUser} />}
        <Container
          flex="1"
          // min-height 0 is what lets a flex child actually shrink and hand the
          // overflow to an inner scroller instead of growing the page.
          minH={0}
          display={isPresentation ? "flex" : undefined}
          flexDirection={isPresentation ? "column" : undefined}
          overflow={isPresentation ? "hidden" : undefined}
          pt={
            isPresentation
              ? isShowMode
                ? 0
                : "var(--muvico-navbar-h, 4.5rem)"
              : isHome
                ? 24
                : isProfile
                  ? 36
                  : 30
          }
          maxW={isPresentation ? "none" : "container.xl"}
          pl={isPresentation ? 0 : 4}
          pr={isPresentation ? 0 : 4}
        >
          <Routes>
            <Route path="/" element={<FrontPage />} />
            <Route
              path="/home"
              element={
                user ? (
                  <HomePage user={user} setUser={setUser} />
                ) : (
                  <Navigate to="/" />
                )
              }
            />
            <Route
              path="/presentation/:id/*"
              element={
                user ? (
                  // userId and setUser used to be passed here too, but
                  // PresentationPage destructures only `user` and has no rest
                  // parameter, so they were never read.
                  <PresentationPage user={user} />
                ) : (
                  <Navigate to="/" />
                )
              }
            />
            <Route
              path="/shared/:token/*"
              element={
                user ? (
                  <PresentationPage user={user} shared />
                ) : (
                  <LoginRedirect />
                )
              }
            />
            <Route path="/demo/*" element={<DemoPage />} />
            <Route
              path="/users"
              element={
                user && user.isAdmin ? <UsersList /> : <Navigate to="/" />
              }
            />
            <Route path="/terms" element={<TermsPage />} />
            <Route
              path="/profile"
              element={user ? <Profile user={user} /> : <Navigate to="/" />}
            />
            <Route
              path="/userspresentations/:id"
              element={<UserPresentations />}
            />
            <Route path="/privacy" element={<PrivacyPage />} />
          </Routes>
        </Container>
        {!isPresentation && <Footer />}
      </Box>
    </ChakraProvider>
  )
}

export default App

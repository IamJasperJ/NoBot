import { currentPaths, type UserPaths } from './user-context'

export { env, sharedPaths } from './config'

export const paths = new Proxy({} as UserPaths, {
  get(_target, property) {
    return Reflect.get(currentPaths(), property)
  },
  set(_target, property, value) {
    return Reflect.set(currentPaths(), property, value)
  },
  ownKeys() {
    return Reflect.ownKeys(currentPaths())
  },
  getOwnPropertyDescriptor(_target, property) {
    return Object.getOwnPropertyDescriptor(currentPaths(), property)
  },
})

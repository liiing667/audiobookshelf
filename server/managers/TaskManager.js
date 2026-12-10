const SocketAuthority = require('../SocketAuthority')
const Task = require('../objects/Task')

/**
 * @typedef TaskString
 * @property {string} text
 * @property {string} key
 * @property {string[]} [subs]
 */

class TaskManager {
  constructor() {
    /** @type {Task[]} */
    this.tasks = []
  }

  /**
   * Emit a task update. Library-specific tasks carry libraryId in task.data and
   * are delivered only to users with access to that library; system-wide tasks
   * retain the historical broadcast behavior.
   *
   * @param {string} evt
   * @param {Task} task
   */
  emitTaskEvent(evt, task) {
    const payload = task.toJSON()
    const libraryId = task.data?.libraryId
    if (libraryId) {
      SocketAuthority.libraryEmitter(evt, payload, libraryId)
    } else {
      SocketAuthority.emitter(evt, payload)
    }
  }

  /**
   * Add task and emit socket task_started event
   *
   * @param {Task} task
   */
  addTask(task) {
    this.tasks.push(task)
    this.emitTaskEvent('task_started', task)
  }

  /**
   * Remove task and emit task_finished event
   *
   * @param {Task} task
   */
  taskFinished(task) {
    if (this.tasks.some((t) => t.id === task.id)) {
      this.tasks = this.tasks.filter((t) => t.id !== task.id)
      this.emitTaskEvent('task_finished', task)
    }
  }

  /**
   * Create new task and add
   *
   * @param {string} action
   * @param {TaskString} titleString
   * @param {TaskString|null} descriptionString
   * @param {boolean} showSuccess
   * @param {Object} [data]
   */
  createAndAddTask(action, titleString, descriptionString, showSuccess, data = {}) {
    const task = new Task()
    task.setData(action, titleString, descriptionString, showSuccess, data)
    this.addTask(task)
    return task
  }

  /**
   * Create new failed task and add
   *
   * @param {string} action
   * @param {TaskString} titleString
   * @param {TaskString|null} descriptionString
   * @param {TaskString} errorMessageString
   */
  createAndEmitFailedTask(action, titleString, descriptionString, errorMessageString) {
    const task = new Task()
    task.setData(action, titleString, descriptionString, false)
    task.setFailed(errorMessageString)
    this.emitTaskEvent('task_started', task)
    return task
  }
}
module.exports = new TaskManager()
